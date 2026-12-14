import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { MesaEstado, Prisma } from '@prisma/client';
import {
  AprovisionamientoService,
  CredencialesIniciales,
} from '../../src/plataforma/aprovisionamiento.service';
import { AprovisionarEstablecimientoDto } from '../../src/plataforma/dto/aprovisionar-establecimiento.dto';
import { TenantPrismaService } from '../../src/prisma/tenant-prisma.service';
import { KeycloakAdminService } from '../../src/keycloak-admin/keycloak-admin.service';
import { AuditLogService } from '../../src/audit-log/audit-log.service';
import { AuditAction } from '../../src/audit-log/audit-action.enum';

/**
 * BL-163 (HU-027), entrega 1: alta idempotente de un establecimiento con el
 * kit mínimo (tenant, restaurante, mesa virtual, Admin y Cocina). Desde
 * BL-581 no se crea el comensal técnico (HU-052: token de invitado de la API).
 */

const TENANT_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const OTRO_TENANT_ID = 'bbbbbbbb-2222-4222-8222-222222222222';
const RESTAURANTE_ID = 'cccccccc-3333-4333-8333-333333333333';
const MESA_VIRTUAL_ID = 'dddddddd-4444-4444-8444-444444444444';
const RUT = '219999999901';
// Alta desde el endpoint: solo el sub del token; el username se busca en Keycloak.
const ACTOR = { id: 'kc-plataforma-1' };

function dtoBase(
  overrides: Partial<AprovisionarEstablecimientoDto> = {},
): AprovisionarEstablecimientoDto {
  return {
    tenantId: TENANT_ID,
    razonSocial: 'Restaurante de Prueba SRL',
    rut: RUT,
    restaurante: {
      nombre: 'Restaurante de Prueba',
      direccion: 'Calle de Prueba 123',
    },
    admin: {
      username: 'prueba-admin',
      email: 'prueba-admin@prueba.bistrolink.local',
      nombre: 'Admin',
      apellido: 'De Prueba',
    },
    cocina: { username: 'prueba-cocina' },
    ...overrides,
  };
}

function crearErrorP2002() {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: '0.0.0',
  });
}

describe('AprovisionamientoService (BL-163)', () => {
  let service: AprovisionamientoService;
  let tx: any;
  let tenantPrisma: { runInTenantContext: jest.Mock };
  let keycloakAdmin: jest.Mocked<
    Pick<
      KeycloakAdminService,
      | 'findUserByUsername'
      | 'createUser'
      | 'assignRealmRole'
      | 'deleteUser'
      | 'completarPerfil'
      | 'findUserById'
    >
  >;
  let auditLog: { registrar: jest.Mock };

  // Estado de la "base" de cada test: qué existe antes del alta.
  let tenantPorRut: { id: string; altaCompletadaEn?: Date | null } | null;
  let tenantPorId: { rut: string } | null;
  let restauranteExistente: { id: string } | null;

  beforeEach(async () => {
    tenantPorRut = null;
    tenantPorId = null;
    restauranteExistente = null;

    tx = {
      tenant: {
        findUnique: jest.fn(({ where }) =>
          Promise.resolve(where.rut ? tenantPorRut : tenantPorId),
        ),
        create: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      restaurante: {
        findUnique: jest.fn(() => Promise.resolve(restauranteExistente)),
        create: jest.fn().mockResolvedValue({ id: RESTAURANTE_ID }),
      },
      mesa: {
        upsert: jest
          .fn()
          .mockResolvedValue({ id: MESA_VIRTUAL_ID, esVirtual: true }),
      },
      usuario: {
        upsert: jest.fn().mockResolvedValue({ id: 'usuario-admin' }),
      },
    };

    tenantPrisma = {
      runInTenantContext: jest.fn((_tenantId: string, fn: any) => fn(tx)),
    };

    keycloakAdmin = {
      findUserByUsername: jest.fn().mockResolvedValue(null),
      createUser: jest.fn(async ({ username }) => `kc-${username}`),
      assignRealmRole: jest.fn().mockResolvedValue(undefined),
      deleteUser: jest.fn().mockResolvedValue(undefined),
      completarPerfil: jest.fn().mockResolvedValue(true),
      findUserById: jest.fn().mockResolvedValue({
        id: 'kc-plataforma-1',
        username: 'dev-daiana-plataforma',
      }),
    };

    auditLog = { registrar: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AprovisionamientoService,
        { provide: TenantPrismaService, useValue: tenantPrisma },
        { provide: KeycloakAdminService, useValue: keycloakAdmin },
        { provide: AuditLogService, useValue: auditLog },
      ],
    }).compile();

    service = await module.resolve(AprovisionamientoService);
  });

  const aprovisionar = (
    dto = dtoBase(),
    credenciales: CredencialesIniciales = {},
  ) => service.aprovisionar(dto, credenciales, ACTOR);

  describe('alta completa (nada existe)', () => {
    it('crea tenant, restaurante y mesa virtual dentro del contexto del tenant nuevo', async () => {
      const resultado = await aprovisionar();

      expect(tenantPrisma.runInTenantContext).toHaveBeenCalledWith(
        TENANT_ID,
        expect.any(Function),
      );
      expect(tx.tenant.create).toHaveBeenCalledWith({
        data: {
          id: TENANT_ID,
          razonSocial: 'Restaurante de Prueba SRL',
          rut: RUT,
          plan: 'BASICO',
          creadoPor: 'dev-daiana-plataforma',
        },
      });
      expect(tx.restaurante.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            tenantId: TENANT_ID,
            timezone: 'America/Montevideo',
          }),
        }),
      );
      expect(tx.mesa.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            restauranteId_numero: { restauranteId: RESTAURANTE_ID, numero: 0 },
          },
          create: expect.objectContaining({
            numero: 0,
            esVirtual: true,
            estado: MesaEstado.LIBRE,
          }),
        }),
      );
      expect(resultado).toEqual(
        expect.objectContaining({
          tenantId: TENANT_ID,
          tenantCreado: true,
          restauranteId: RESTAURANTE_ID,
          restauranteCreado: true,
          mesaVirtualId: MESA_VIRTUAL_ID,
        }),
      );
    });

    it('[TC-U-636] crea Admin y Cocina en Keycloak, con el tenant_id y el rol de cada uno, y ningún comensal técnico (BL-581)', async () => {
      await aprovisionar();

      expect(keycloakAdmin.createUser).toHaveBeenCalledTimes(2);
      for (const username of ['prueba-admin', 'prueba-cocina']) {
        expect(keycloakAdmin.createUser).toHaveBeenCalledWith(
          expect.objectContaining({ username, tenantId: TENANT_ID }),
        );
      }
      expect(keycloakAdmin.assignRealmRole).toHaveBeenCalledWith(
        'kc-prueba-admin',
        'ADMIN',
      );
      expect(keycloakAdmin.assignRealmRole).toHaveBeenCalledWith(
        'kc-prueba-cocina',
        'COCINA',
      );
      expect(keycloakAdmin.assignRealmRole).not.toHaveBeenCalledWith(
        expect.anything(),
        'COMENSAL',
      );
      expect(keycloakAdmin.createUser).not.toHaveBeenCalledWith(
        expect.objectContaining({
          username: expect.stringMatching(/^comensal-/),
        }),
      );
    });

    it('crea los usuarios con el perfil completo que exige el realm (sin VERIFY_PROFILE en el primer login)', async () => {
      await aprovisionar();

      expect(keycloakAdmin.createUser).toHaveBeenCalledWith(
        expect.objectContaining({
          username: 'prueba-admin',
          email: 'prueba-admin@prueba.bistrolink.local',
          firstName: 'Admin',
          lastName: 'De Prueba',
        }),
      );
      expect(keycloakAdmin.createUser).toHaveBeenCalledWith(
        expect.objectContaining({
          username: 'prueba-cocina',
          email: 'prueba-cocina@tecnico.bistrolink.local',
          firstName: 'Cocina',
          lastName: 'BistroLink',
        }),
      );
    });

    it('la cuenta Cocina usa el email indicado si viene en los datos', async () => {
      await aprovisionar(
        dtoBase({
          cocina: { username: 'prueba-cocina', email: 'cocina@restaurante.uy' },
        }),
      );

      expect(keycloakAdmin.createUser).toHaveBeenCalledWith(
        expect.objectContaining({
          username: 'prueba-cocina',
          email: 'cocina@restaurante.uy',
        }),
      );
    });

    it('crea la fila de usuario solo para el Admin (Cocina no tiene fila, Anexo 6 §4.3)', async () => {
      await aprovisionar();

      expect(tx.usuario.upsert).toHaveBeenCalledTimes(1);
      expect(tx.usuario.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { keycloakId: 'kc-prueba-admin' },
          create: expect.objectContaining({
            tenantId: TENANT_ID,
            restauranteId: RESTAURANTE_ID,
            rol: 'ADMIN',
            // BL-361: nombre y apellido también en la fila.
            nombre: 'Admin',
            apellido: 'De Prueba',
          }),
        }),
      );
    });

    it('con contraseña provista: la usa como permanente y no la devuelve', async () => {
      const resultado = await aprovisionar(dtoBase(), {
        admin: 'Admin-fija-123',
      });

      expect(keycloakAdmin.createUser).toHaveBeenCalledWith(
        expect.objectContaining({
          username: 'prueba-admin',
          temporaryPassword: 'Admin-fija-123',
          temporary: false,
        }),
      );
      const admin = resultado.usuarios.find((u) => u.rol === 'ADMIN');
      expect(admin?.passwordGenerada).toBeUndefined();
    });

    it('sin contraseña provista: genera una temporal y la devuelve solo para ese usuario', async () => {
      const resultado = await aprovisionar(dtoBase(), {
        admin: 'Admin-fija-123',
      });

      const cocina = resultado.usuarios.find((u) => u.rol === 'COCINA');
      expect(cocina?.passwordGenerada).toEqual(expect.any(String));
      expect(cocina?.passwordGenerada?.length).toBeGreaterThanOrEqual(16);
      expect(keycloakAdmin.createUser).toHaveBeenCalledWith(
        expect.objectContaining({
          username: 'prueba-cocina',
          temporaryPassword: cocina?.passwordGenerada,
          temporary: true,
        }),
      );
    });

    it('guarda como "creado por" el username de Keycloak del actor (alta desde el endpoint)', async () => {
      await aprovisionar();

      expect(keycloakAdmin.findUserById).toHaveBeenCalledWith(
        'kc-plataforma-1',
      );
      expect(tx.tenant.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ creadoPor: 'dev-daiana-plataforma' }),
      });
    });

    it('si el actor trae nombre (script), lo usa sin consultar Keycloak', async () => {
      await service.aprovisionar(
        dtoBase(),
        {},
        {
          id: 'script:daiana',
          nombre: 'script:daiana',
        },
      );

      expect(keycloakAdmin.findUserById).not.toHaveBeenCalled();
      expect(tx.tenant.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ creadoPor: 'script:daiana' }),
      });
    });

    it('si Keycloak no encuentra al actor, guarda su id', async () => {
      keycloakAdmin.findUserById.mockResolvedValue(null);

      await aprovisionar();

      expect(tx.tenant.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ creadoPor: 'kc-plataforma-1' }),
      });
    });

    it('audita el alta sin usernames ni contraseñas', async () => {
      await aprovisionar();

      expect(auditLog.registrar).toHaveBeenCalledWith({
        action: AuditAction.ESTABLECIMIENTO_APROVISIONADO,
        tenantId: TENANT_ID,
        actorKeycloakId: 'kc-plataforma-1',
        targetUsuarioId: 'usuario-admin',
        detalle: {
          restauranteId: RESTAURANTE_ID,
          tenantCreado: true,
          restauranteCreado: true,
          usuariosCreados: ['ADMIN', 'COCINA'],
        },
      });
      const registro = JSON.stringify(auditLog.registrar.mock.calls[0][0]);
      expect(registro).not.toContain('prueba-admin');
    });
  });

  describe('cola del KDS en el alta (BL-472)', () => {
    it('[TC-U-502] guarda en el restaurante nuevo el límite elegido', async () => {
      await aprovisionar(
        dtoBase({
          restaurante: {
            nombre: 'Restaurante de Prueba',
            direccion: 'Calle de Prueba 123',
            limitePedidosEnPreparacion: 5,
          },
        }),
      );

      expect(tx.restaurante.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ limitePedidosEnPreparacion: 5 }),
        }),
      );
    });

    it.each([
      ['sin el campo', undefined],
      ['con null (se descartó)', null],
    ])(
      '[TC-U-503] %s, el restaurante queda con la cola desactivada (null)',
      async (_caso, limite) => {
        await aprovisionar(
          dtoBase({
            restaurante: {
              nombre: 'Restaurante de Prueba',
              direccion: 'Calle de Prueba 123',
              ...(limite === undefined
                ? {}
                : { limitePedidosEnPreparacion: limite }),
            },
          }),
        );

        expect(tx.restaurante.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ limitePedidosEnPreparacion: null }),
          }),
        );
      },
    );

    it('[TC-U-504] un alta repetida no cambia la cola del restaurante que ya existe', async () => {
      restauranteExistente = { id: RESTAURANTE_ID };

      await aprovisionar(
        dtoBase({
          restaurante: {
            nombre: 'Restaurante de Prueba',
            direccion: 'Calle de Prueba 123',
            limitePedidosEnPreparacion: 5,
          },
        }),
      );

      expect(tx.restaurante.create).not.toHaveBeenCalled();
    });
  });

  describe('idempotencia', () => {
    beforeEach(() => {
      tenantPorRut = { id: TENANT_ID };
      tenantPorId = { rut: RUT };
      restauranteExistente = { id: RESTAURANTE_ID };
      keycloakAdmin.findUserByUsername.mockImplementation(async (username) => ({
        id: `kc-${username}`,
        username,
        email: `${username}@ya.existente`,
        firstName: 'Nombre',
        lastName: 'Apellido',
        attributes: { tenant_id: [TENANT_ID] },
      }));
    });

    it('si todo existe, no crea nada ni cambia contraseñas, y devuelve los mismos ids', async () => {
      const resultado = await aprovisionar(dtoBase(), {
        admin: 'otra-contraseña',
      });

      expect(tx.tenant.create).not.toHaveBeenCalled();
      expect(tx.restaurante.create).not.toHaveBeenCalled();
      expect(keycloakAdmin.createUser).not.toHaveBeenCalled();
      expect(resultado.tenantCreado).toBe(false);
      expect(resultado.restauranteCreado).toBe(false);
      expect(resultado.restauranteId).toBe(RESTAURANTE_ID);
      expect(resultado.usuarios.every((u) => !u.creado)).toBe(true);
      expect(resultado.usuarios.some((u) => u.passwordGenerada)).toBe(false);
    });

    it('si el perfil de los usuarios ya está completo, no lo toca', async () => {
      const resultado = await aprovisionar();

      expect(keycloakAdmin.completarPerfil).not.toHaveBeenCalled();
      expect(resultado.usuarios.every((u) => !u.perfilCompletado)).toBe(true);
    });

    it('completa el perfil de un usuario que ya existía sin email, nombre o apellido', async () => {
      keycloakAdmin.findUserByUsername.mockImplementation(async (username) => ({
        id: `kc-${username}`,
        username,
        attributes: { tenant_id: [TENANT_ID] },
      }));

      const resultado = await aprovisionar();

      expect(keycloakAdmin.completarPerfil).toHaveBeenCalledWith(
        'kc-prueba-admin',
        {
          email: 'prueba-admin@prueba.bistrolink.local',
          firstName: 'Admin',
          lastName: 'De Prueba',
        },
      );
      expect(keycloakAdmin.createUser).not.toHaveBeenCalled();
      expect(resultado.usuarios.every((u) => u.perfilCompletado)).toBe(true);
      expect(resultado.usuarios.every((u) => !u.creado)).toBe(true);
    });

    it('vuelve a asignar los roles (completa un alta que se cortó después de crear el usuario)', async () => {
      await aprovisionar();

      expect(keycloakAdmin.assignRealmRole).toHaveBeenCalledWith(
        'kc-prueba-admin',
        'ADMIN',
      );
      expect(keycloakAdmin.assignRealmRole).toHaveBeenCalledWith(
        'kc-prueba-cocina',
        'COCINA',
      );
    });

    it('la mesa virtual y la fila del Admin se aseguran con upsert (no se duplican)', async () => {
      await aprovisionar();

      expect(tx.mesa.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ update: {} }),
      );
      expect(tx.usuario.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ update: {} }),
      );
    });

    it('sin tenantId en los datos, encuentra el tenant existente por RUT', async () => {
      const sinTenantId = dtoBase();
      delete sinTenantId.tenantId;

      const resultado = await aprovisionar(sinTenantId);

      expect(resultado.tenantId).toBe(TENANT_ID);
      expect(tx.tenant.create).not.toHaveBeenCalled();
    });
  });

  // BL-624: repetir el alta con el mismo RUT y otros usuarios creaba un
  // segundo Administrador y una segunda cuenta Cocina.
  describe('alta repetida de un establecimiento completo (BL-624)', () => {
    const delEstablecimiento =
      (usernames: string[]) => async (username: string) =>
        usernames.includes(username)
          ? {
              id: `kc-${username}`,
              username,
              email: `${username}@ya.existente`,
              firstName: 'Nombre',
              lastName: 'Apellido',
              attributes: { tenant_id: [TENANT_ID] },
            }
          : null;

    beforeEach(() => {
      tenantPorRut = {
        id: TENANT_ID,
        altaCompletadaEn: new Date('2026-11-20'),
      };
      tenantPorId = { rut: RUT };
      restauranteExistente = { id: RESTAURANTE_ID };
    });

    it('[TC-U-713] BL-624: con otros usernames responde 409 y no crea usuarios ni escribe en la base', async () => {
      keycloakAdmin.findUserByUsername.mockImplementation(
        delEstablecimiento(['prueba-admin', 'prueba-cocina']),
      );
      const sinTenantId = dtoBase({
        admin: { ...dtoBase().admin, username: 'otro-admin' },
        cocina: { username: 'otra-cocina' },
      });
      delete sinTenantId.tenantId;

      await expect(aprovisionar(sinTenantId)).rejects.toThrow(
        'Ya existe un establecimiento con ese RUT',
      );
      expect(keycloakAdmin.createUser).not.toHaveBeenCalled();
      expect(keycloakAdmin.assignRealmRole).not.toHaveBeenCalled();
      expect(tx.tenant.create).not.toHaveBeenCalled();
      expect(tx.mesa.upsert).not.toHaveBeenCalled();
      expect(tx.usuario.upsert).not.toHaveBeenCalled();
      expect(auditLog.registrar).not.toHaveBeenCalled();
    });

    it('[TC-U-714] BL-624: alcanza con que uno de los dos sea nuevo, o de otro establecimiento, para rechazarlo', async () => {
      keycloakAdmin.findUserByUsername.mockImplementation(
        delEstablecimiento(['prueba-admin']),
      );
      await expect(aprovisionar()).rejects.toThrow(ConflictException);

      keycloakAdmin.findUserByUsername.mockImplementation(async (username) => ({
        id: `kc-${username}`,
        username,
        attributes: { tenant_id: [OTRO_TENANT_ID] },
      }));
      await expect(aprovisionar()).rejects.toThrow(ConflictException);
      expect(keycloakAdmin.createUser).not.toHaveBeenCalled();
    });

    it('[TC-U-715] BL-624: con los mismos usuarios sigue siendo idempotente (no crea nada ni cambia contraseñas)', async () => {
      keycloakAdmin.findUserByUsername.mockImplementation(
        delEstablecimiento(['prueba-admin', 'prueba-cocina']),
      );

      const resultado = await aprovisionar();

      expect(keycloakAdmin.createUser).not.toHaveBeenCalled();
      expect(resultado.usuarios.every((u) => !u.creado)).toBe(true);
      expect(resultado.usuarios.some((u) => u.passwordGenerada)).toBe(false);
    });

    it('[TC-U-716] BL-624: un alta incompleta se puede reintentar y crea el usuario que falta', async () => {
      tenantPorRut = { id: TENANT_ID, altaCompletadaEn: null };
      keycloakAdmin.findUserByUsername.mockImplementation(
        delEstablecimiento(['prueba-admin']),
      );

      const resultado = await aprovisionar();

      expect(keycloakAdmin.createUser).toHaveBeenCalledTimes(1);
      expect(keycloakAdmin.createUser).toHaveBeenCalledWith(
        expect.objectContaining({ username: 'prueba-cocina' }),
      );
      expect(resultado.usuarios.find((u) => u.rol === 'COCINA')?.creado).toBe(
        true,
      );
    });
  });

  describe('fin del alta (BL-410)', () => {
    it('marca el alta como completa en la misma transacción que la fila del Admin', async () => {
      await aprovisionar();

      expect(tx.tenant.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.tenant.updateMany).toHaveBeenCalledWith({
        where: { id: TENANT_ID, altaCompletadaEn: null },
        data: { altaCompletadaEn: expect.any(Date) },
      });
      // Después de la fila del Admin: es el último paso del kit mínimo.
      expect(tx.usuario.upsert.mock.invocationCallOrder[0]).toBeLessThan(
        tx.tenant.updateMany.mock.invocationCallOrder[0],
      );
    });

    it('un alta repetida no pisa la fecha (solo actualiza si estaba nula)', async () => {
      tx.tenant.updateMany.mockResolvedValue({ count: 0 });

      await expect(aprovisionar()).resolves.toBeDefined();
      expect(tx.tenant.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: TENANT_ID, altaCompletadaEn: null },
        }),
      );
    });

    it('si Keycloak falla, el alta queda incompleta (no se marca)', async () => {
      keycloakAdmin.createUser.mockRejectedValueOnce(
        new Error('Keycloak caído'),
      );

      await expect(aprovisionar()).rejects.toThrow('Keycloak caído');
      expect(tx.tenant.updateMany).not.toHaveBeenCalled();
    });

    it('si falla la fila del Admin, el alta queda incompleta (no se marca)', async () => {
      tx.usuario.upsert.mockRejectedValueOnce(crearErrorP2002());

      await expect(aprovisionar()).rejects.toBeInstanceOf(ConflictException);
      expect(tx.tenant.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('sin tenantId y con un RUT nuevo', () => {
    it('crea el tenant con un id nuevo y usa ese mismo id en todo el alta', async () => {
      const sinTenantId = dtoBase();
      delete sinTenantId.tenantId;

      const resultado = await aprovisionar(sinTenantId);

      expect(resultado.tenantId).toMatch(/^[0-9a-f-]{36}$/);
      expect(tx.tenant.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ id: resultado.tenantId }),
      });
      expect(keycloakAdmin.createUser).toHaveBeenCalledWith(
        expect.objectContaining({
          username: 'prueba-admin',
          tenantId: resultado.tenantId,
        }),
      );
    });
  });

  describe('conflictos (no adopta datos de otro establecimiento)', () => {
    it('rechaza con 409 si el RUT ya pertenece a otro tenant, sin tocar Keycloak', async () => {
      tenantPorRut = { id: OTRO_TENANT_ID };

      await expect(aprovisionar()).rejects.toThrow(ConflictException);
      expect(tx.tenant.create).not.toHaveBeenCalled();
      expect(keycloakAdmin.createUser).not.toHaveBeenCalled();
    });

    it('rechaza con 409 si el tenantId ya existe con otro RUT', async () => {
      tenantPorId = { rut: '210000000000' };

      await expect(aprovisionar()).rejects.toThrow(
        'El tenantId indicado ya existe con otro RUT',
      );
    });

    it('rechaza con 409 si el tenant ya tiene otro restaurante', async () => {
      tenantPorRut = { id: TENANT_ID };
      tenantPorId = { rut: RUT };
      restauranteExistente = { id: 'eeeeeeee-5555-4555-8555-555555555555' };

      await expect(
        aprovisionar(
          dtoBase({
            restaurante: {
              id: RESTAURANTE_ID,
              nombre: 'Otro',
              direccion: 'Otra',
            },
          }),
        ),
      ).rejects.toThrow('un tenant tiene un solo restaurante');
      expect(tx.restaurante.create).not.toHaveBeenCalled();
    });

    it('rechaza con 409 si la mesa número 0 existe y no es virtual', async () => {
      tx.mesa.upsert.mockResolvedValue({ id: 'mesa-0', esVirtual: false });

      await expect(aprovisionar()).rejects.toThrow(ConflictException);
      expect(keycloakAdmin.createUser).not.toHaveBeenCalled();
    });

    it('rechaza con 409 si un usuario de Keycloak con ese username es de otro tenant', async () => {
      keycloakAdmin.findUserByUsername.mockImplementation(async (username) =>
        username === 'prueba-admin'
          ? {
              id: 'kc-ajeno',
              username,
              attributes: { tenant_id: [OTRO_TENANT_ID] },
            }
          : null,
      );

      await expect(aprovisionar()).rejects.toThrow(ConflictException);
      expect(keycloakAdmin.assignRealmRole).not.toHaveBeenCalledWith(
        'kc-ajeno',
        expect.anything(),
      );
    });

    it('rechaza con 409 un usuario existente sin tenant_id', async () => {
      keycloakAdmin.findUserByUsername.mockImplementation(async (username) =>
        username === 'prueba-admin' ? { id: 'kc-sin-tenant', username } : null,
      );

      await expect(aprovisionar()).rejects.toThrow(ConflictException);
    });

    it('traduce una violación de unicidad de la base (P2002) a 409', async () => {
      tx.restaurante.create.mockRejectedValue(crearErrorP2002());

      await expect(
        aprovisionar(
          dtoBase({
            restaurante: {
              id: RESTAURANTE_ID,
              nombre: 'R',
              direccion: 'D',
            },
          }),
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('repropaga los errores de base que no son de unicidad', async () => {
      tx.restaurante.create.mockRejectedValue(
        new Error('la base de datos no responde'),
      );

      await expect(aprovisionar()).rejects.toThrow(
        'la base de datos no responde',
      );
    });
  });

  describe('validaciones previas', () => {
    it('rechaza con 400 si Admin y Cocina tienen el mismo username, sin escribir nada', async () => {
      await expect(
        aprovisionar(dtoBase({ cocina: { username: 'prueba-admin' } })),
      ).rejects.toThrow(BadRequestException);
      expect(tenantPrisma.runInTenantContext).not.toHaveBeenCalled();
    });

    it('rechaza con 400 un username con el prefijo reservado «comensal-»', async () => {
      await expect(
        aprovisionar(
          dtoBase({ admin: { ...dtoBase().admin, username: 'comensal-algo' } }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('[TC-U-637] ya no necesita KEYCLOAK_COMENSAL_PASSWORD (BL-581)', async () => {
      const original = process.env.KEYCLOAK_COMENSAL_PASSWORD;
      delete process.env.KEYCLOAK_COMENSAL_PASSWORD;
      try {
        await expect(aprovisionar()).resolves.toBeDefined();
      } finally {
        if (original !== undefined) {
          process.env.KEYCLOAK_COMENSAL_PASSWORD = original;
        }
      }
    });
  });

  describe('compensación en Keycloak', () => {
    it('si falla la asignación del rol de un usuario recién creado, lo borra y propaga el error', async () => {
      keycloakAdmin.assignRealmRole.mockImplementation(async (_id, rol) => {
        if (rol === 'COCINA') throw new Error('Keycloak no disponible');
      });

      await expect(aprovisionar()).rejects.toThrow('Keycloak no disponible');
      expect(keycloakAdmin.deleteUser).toHaveBeenCalledWith('kc-prueba-cocina');
      expect(keycloakAdmin.deleteUser).not.toHaveBeenCalledWith(
        'kc-prueba-admin',
      );
      expect(auditLog.registrar).not.toHaveBeenCalled();
    });

    it('no oculta el error original aunque la compensación también falle', async () => {
      keycloakAdmin.assignRealmRole.mockRejectedValue(
        new Error('Keycloak no disponible'),
      );
      keycloakAdmin.deleteUser.mockRejectedValue(
        new Error('Keycloak tampoco responde'),
      );

      await expect(aprovisionar()).rejects.toThrow('Keycloak no disponible');
    });

    it('no borra un usuario que ya existía si falla la asignación de su rol', async () => {
      keycloakAdmin.findUserByUsername.mockImplementation(async (username) => ({
        id: `kc-${username}`,
        username,
        attributes: { tenant_id: [TENANT_ID] },
      }));
      keycloakAdmin.assignRealmRole.mockRejectedValue(
        new Error('Keycloak no disponible'),
      );

      await expect(aprovisionar()).rejects.toThrow('Keycloak no disponible');
      expect(keycloakAdmin.deleteUser).not.toHaveBeenCalled();
    });
  });
});
