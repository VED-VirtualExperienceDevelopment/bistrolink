#!/usr/bin/env node
/**
 * BL-177: carga en Kiwi TCMS los casos de integración (TC-I) que están en el
 * código y faltan en el Test Plan «Integration tests», y avisa los que tienen
 * un título distinto al del código.
 *
 * Por qué: el plugin de JUnit de Kiwi busca cada test por su título exacto
 * (Summary). Si no lo encuentra, crea un caso nuevo solo con el título. Con
 * todos los casos cargados antes, la primera corrida del pipeline registra
 * los resultados en los casos completos y no crea duplicados.
 *
 * Uso (desde la raíz del repo, con Node 22):
 *
 *   $env:KIWI_TCMS_URL = "https://<instancia>"     # sin /json-rpc/ al final
 *   $env:KIWI_TCMS_USERNAME = "<usuario>"
 *   $env:KIWI_TCMS_PASSWORD = "<contraseña>"
 *   node scripts/kiwi/cargar-casos-integracion.mjs            # solo muestra
 *   node scripts/kiwi/cargar-casos-integracion.mjs --aplicar  # carga
 *   node scripts/kiwi/cargar-casos-integracion.mjs --descripciones            # muestra
 *   node scripts/kiwi/cargar-casos-integracion.mjs --aplicar --descripciones  # carga
 *
 * Sin --aplicar no cambia nada en Kiwi: lista qué casos ya están, cuáles se
 * crearían y cuáles tienen otro título. Con --aplicar:
 * - crea los que faltan (Status CONFIRMED, Automated, Script, Requirement,
 *   Category, Priority, Component y Tags de la tabla de abajo) y los agrega
 *   al plan;
 * - corrige el título de los que existen con el mismo TC-I y otro texto.
 *
 * Con --descripciones, además, compara la descripción de cada caso que tenga
 * un bloque `## TC-I-NNN` en descripciones-integracion.md (al lado de este
 * script) y, con --aplicar, reemplaza las que cambiaron. Los casos que no
 * están en ese archivo no se tocan.
 *
 * BL-435: con --e2e hace lo mismo con los E2E de Playwright (TC-E, en los
 * .spec.ts de e2e/ y sus subcarpetas), contra el Test Plan «E2E-Playwright»
 * y con las descripciones de descripciones-e2e.md:
 *
 *   node scripts/kiwi/cargar-casos-integracion.mjs --e2e --descripciones
 *   node scripts/kiwi/cargar-casos-integracion.mjs --e2e --aplicar --descripciones
 *
 * Con --contrato, lo mismo con los contratos PactJS (TC-C, en los
 * .pact.spec.ts de apps/backend/test/contract), contra el Test Plan
 * «Contract-PactJS» y con descripciones-contrato.md (ver el README de esa
 * carpeta):
 *
 *   node scripts/kiwi/cargar-casos-integracion.mjs --contrato --descripciones
 *   node scripts/kiwi/cargar-casos-integracion.mjs --contrato --aplicar --descripciones
 *
 * BL-607: con --performance, lo mismo con los casos de performance (TC-P),
 * contra el Test Plan «Performance-k6-Lighthouse» y con
 * descripciones-performance.md. Los títulos salen de
 * .github/workflows/performance.yml: k6 y Lighthouse no tienen un test() con
 * título, y ese workflow arma el JUnit con el Summary exacto de cada caso
 * (TC-P-001 a 003) y lee el de Playwright (TC-P-004):
 *
 *   node scripts/kiwi/cargar-casos-integracion.mjs --performance --descripciones
 *   node scripts/kiwi/cargar-casos-integracion.mjs --performance --aplicar --descripciones
 *
 * En todos los modos, con --aplicar también pasa a CONFIRMED los casos del
 * código que en Kiwi siguen en otro estado (PROPOSED): se corre después de
 * una corrida en verde.
 *
 * Duplicados y renumerados: si en el plan hay más de un caso para el mismo
 * número (el plugin de JUnit crea uno nuevo cuando no encuentra el título
 * exacto), queda el de título exacto más completo. Los demás, y los de
 * números que ya no existen en el código, se listan y, con --aplicar, se
 * sacan del plan, pasan a DISABLED y su título empieza con «[RETIRADO]»,
 * para que el plugin no les vuelva a registrar resultados.
 *
 * Campos vacíos: en los casos que quedan, completa la categoría, el
 * requirement, el script, la descripción, los tags y el componente que
 * falten, con los datos de la tabla. No pisa lo que ya está cargado.
 *
 * Se puede correr las veces que haga falta: lo que ya está igual no se toca.
 * Las credenciales salen de variables de entorno, nunca del repositorio.
 */

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const APLICAR = process.argv.includes("--aplicar");
const DESCRIPCIONES = process.argv.includes("--descripciones");
const E2E = process.argv.includes("--e2e");
const CONTRATO = process.argv.includes("--contrato");
const PERFORMANCE = process.argv.includes("--performance");
if ([E2E, CONTRATO, PERFORMANCE].filter(Boolean).length > 1) {
  console.error("Usá solo uno de --e2e, --contrato o --performance.");
  process.exit(1);
}

/**
 * Qué se carga: los tests de integración (por defecto), con --e2e los E2E
 * de Playwright (BL-435) y con --contrato los contratos PactJS. Cada tipo
 * tiene su prefijo, su carpeta, su Test Plan y su archivo de descripciones.
 */
// -t de Jest y -g de Playwright son expresiones regulares: se escapan los
// signos del título.
const comoRegex = (texto) => texto.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const CONFIG_CONTRATO = {
  prefijo: "TC-C",
  directorio: "apps/backend/test/contract",
  esSpec: (archivo) => archivo.endsWith(".pact.spec.ts"),
  plan: "Contract-PactJS",
  descripciones: "descripciones-contrato.md",
  // Corre solo ese contrato (sin la línea: cambia con cualquier edición).
  comando: (_archivo, titulo) =>
    `npm run test:pact --workspace=backend -- -t '${comoRegex(sinPrefijo(titulo))}'`,
};
// BL-607: comando que corre cada caso de performance por separado. El título
// está en performance.yml, pero lo que se ejecuta es el script de k6, Lighthouse
// CI o el proyecto «performance» de Playwright (contra staging, con BASE_URL o
// API_URL apuntando a staging, como en el workflow).
const COMANDOS_PERFORMANCE = {
  1: "k6 run k6/load-test.js",
  2: "k6 run k6/pedidos-carga.js",
  3: "npx @lhci/cli@0.14.x autorun",
  4: "npx playwright test --project=performance",
};
const CONFIG_PERFORMANCE = {
  prefijo: "TC-P",
  directorio: ".github/workflows",
  esSpec: (archivo) => archivo === "performance.yml",
  plan: "Performance-k6-Lighthouse",
  descripciones: "descripciones-performance.md",
  comando: (archivo, titulo) => {
    const numero = Number(/^\[TC-P-(\d{3})\]/.exec(titulo)?.[1]);
    return (
      COMANDOS_PERFORMANCE[numero] ??
      `.github/workflows/${archivo.replace(/:\d+$/, "")}`
    );
  },
};
const TIPO = PERFORMANCE
  ? CONFIG_PERFORMANCE
  : CONTRATO
    ? CONFIG_CONTRATO
    : E2E
      ? {
          prefijo: "TC-E",
          directorio: "e2e",
          // Recursivo: los specs van por carpeta de dominio (e2e/comensal/...).
          // support/ no tiene specs.
          esSpec: (archivo) => archivo.endsWith(".spec.ts"),
          plan: "E2E-Playwright",
          descripciones: "descripciones-e2e.md",
          // Mismo formato que TC-E-001 a 016: el comando que corre solo ese
          // test, con la ruta sin la línea (cambia con cualquier edición) y -g
          // con el título sin el prefijo (es una expresión regular: se escapan
          // los signos).
          comando: (archivo, titulo) =>
            `npx playwright test e2e/${archivo.replace(/:\d+$/, "")} -g '${comoRegex(sinPrefijo(titulo))}'`,
        }
      : {
          prefijo: "TC-I",
          directorio: "apps/backend/test/integration",
          esSpec: (archivo) =>
            archivo.endsWith(".e2e-spec.ts") && !archivo.includes("/"),
          plan: "Integration tests",
          descripciones: "descripciones-integracion.md",
          comando: (archivo) => archivo,
        };
const DIRECTORIO_TESTS = TIPO.directorio;
const NOMBRE_PLAN = TIPO.plan;
const ARCHIVO_DESCRIPCIONES = join(
  dirname(fileURLToPath(import.meta.url)),
  TIPO.descripciones,
);

/**
 * Datos de cada caso nuevo, con los criterios de
 * Mapeo-Test-Cases-Kiwi-TCMS-Integracion.md (Category, Priority P1 a P3,
 * Component y Tags). Un TC-I del código que no esté acá y falte en Kiwi se
 * crea con DATOS_POR_DEFECTO y se avisa, para completarlo a mano.
 */
const usuarios = (ticket, extra = {}) => ({
  component: "keycloak",
  requirement: "HU-013",
  ...extra,
  tags: ["HU-013", ticket, ...(extra.tags ?? [])],
});
const sesionMesa = (extra = {}) => ({
  component: "mesas",
  requirement: "HU-017",
  ...extra,
  tags: ["HU-017", "BL-60", ...(extra.tags ?? [])],
});
// BL-416: gestión de establecimientos por la plataforma (BL-404).
const plataforma = (ticket, extra = {}) => ({
  component: "plataforma",
  requirement: "BL-404",
  ...extra,
  tags: ["BL-404", ticket, ...(extra.tags ?? [])],
});
const pagosPendientes = (extra = {}) => ({
  component: "api",
  requirement: "HU-032",
  ...extra,
  tags: ["HU-032", "BL-202", "pagos", ...(extra.tags ?? [])],
});
// BL-435: CRUD de la carta (BL-52/BL-53, HU-005), en menu-admin.e2e-spec.ts.
// HU-035 (BL-205): registro de auditoría.
const auditoria = (extra = {}) => ({
  component: "api",
  requirement: "HU-035",
  ...extra,
  tags: ["HU-035", "BL-205", "auditoria", ...(extra.tags ?? [])],
});
// HU-031 (BL-201): cobro en efectivo.
const cobroEfectivo = (extra = {}) => ({
  component: "api",
  requirement: "HU-031",
  ...extra,
  tags: ["HU-031", "BL-201", "pagos", ...(extra.tags ?? [])],
});
// HU-007b (BL-80): cobro con el POS del local que registra el mozo.
const cobroPos = (extra = {}) => ({
  component: "api",
  requirement: "HU-007b",
  ...extra,
  tags: ["HU-007b", "BL-80", "pagos", "pos", ...(extra.tags ?? [])],
});
// HU-024 (BL-104): cancelación de un pedido pagado y devolución.
const cancelacion = (extra = {}) => ({
  component: "api",
  requirement: "HU-024",
  ...extra,
  tags: ["HU-024", "BL-104", "pagos", ...(extra.tags ?? [])],
});
// HU-011 (BL-488): ventas de BistroLink al POS del local.
const sincronizacionPos = (extra = {}) => ({
  component: "api",
  requirement: "HU-011",
  ...extra,
  tags: ["HU-011", "BL-488", "BL-100", "pos", ...(extra.tags ?? [])],
});
// HU-031b (BL-442): el comensal de una mesa pide pagar en efectivo.
const solicitudEfectivo = (extra = {}) => ({
  component: "api",
  requirement: "HU-031b",
  ...extra,
  tags: ["HU-031b", "BL-442", "pagos", ...(extra.tags ?? [])],
});
// HU-040 (BL-210): pedidos para retirar por el enlace web del local.
const retiro = (extra = {}) => ({
  component: "api",
  requirement: "HU-040",
  ...extra,
  tags: ["HU-040", "BL-210", "pedidos", "retiro", ...(extra.tags ?? [])],
});
// HU-033 (BL-203): link de pago que genera el mozo.
const linkPago = (extra = {}) => ({
  component: "api",
  requirement: "HU-033",
  ...extra,
  tags: ["HU-033", "BL-203", "pagos", "link-de-pago", ...(extra.tags ?? [])],
});
// HU-010 (BL-112): bot de pedidos para retirar por WhatsApp (Evolution API).
const whatsapp = (extra = {}) => ({
  component: "api",
  requirement: "HU-010",
  ...extra,
  tags: ["HU-010", "BL-112", "whatsapp", "retiro", ...(extra.tags ?? [])],
});
// HU-039 (BL-209): pedido cargado por el mozo.
const pedidoMozo = (extra = {}) => ({
  component: "api",
  requirement: "HU-039",
  ...extra,
  tags: ["HU-039", "BL-209", "pedidos", ...(extra.tags ?? [])],
});
const cartaAdmin = (extra = {}) => ({
  component: "api",
  requirement: "HU-005",
  ...extra,
  tags: ["HU-005", "BL-52", ...(extra.tags ?? [])],
});
// BL-402 (BL-392): Gestión de Carta contra la base real, en
// gestion-carta.e2e-spec.ts. El ticket de cada caso es el que hizo el cambio.
const gestionCarta = (ticket, extra = {}) => ({
  component: "api",
  requirement: "HU-005",
  ...extra,
  tags: ["HU-005", "BL-392", ticket, ...(extra.tags ?? [])],
});
// HU-044 (BL-537): «Sugerencia del local», en gestion-carta.e2e-spec.ts.
const sugerenciaLocal = (extra = {}) => ({
  component: "api",
  requirement: "HU-044",
  ...extra,
  tags: ["HU-044", "BL-537", "carta", ...(extra.tags ?? [])],
});
// HU-045 (BL-543): insignia «Más pedido», en mas-pedido.e2e-spec.ts.
const masPedido = (extra = {}) => ({
  component: "api",
  requirement: "HU-045",
  ...extra,
  tags: ["HU-045", "BL-543", "BL-547", "menu-publico", ...(extra.tags ?? [])],
});
// HU-046 (BL-544): complementos antes de pagar. Platos sugeribles en
// gestion-carta.e2e-spec.ts (BL-551); reglas y endpoint en
// complementos.e2e-spec.ts (BL-552).
const complementos = (ticket, extra = {}) => ({
  component: "api",
  requirement: "HU-046",
  ...extra,
  tags: ["HU-046", "BL-544", ticket, ...(extra.tags ?? [])],
});
// HU-020 (BL-72): configuración del establecimiento, en
// configuracion-establecimiento.e2e-spec.ts.
// HU-052 (BL-576): token de invitado del comensal, firmado por la API.
const tokenInvitado = (extra = {}) => ({
  component: "api",
  requirement: "HU-052",
  ...extra,
  tags: [
    "HU-052",
    "BL-576",
    "BL-578",
    "seguridad",
    "autenticacion",
    ...(extra.tags ?? []),
  ],
});
// BL-448: avisos de efectivo que no se pierden en el KDS (HU-031b).
const avisoEfectivo = (extra = {}) => ({
  component: "api",
  requirement: "HU-031b",
  ...extra,
  tags: ["HU-031b", "BL-448", "pagos", "kds", ...(extra.tags ?? [])],
});
const configuracionEstablecimiento = (extra = {}) => ({
  component: "api",
  requirement: "HU-020",
  ...extra,
  tags: ["HU-020", "BL-72", ...(extra.tags ?? [])],
});
// HU-012 (BL-108 y BL-219): dashboard de reportes, en reportes.e2e-spec.ts.
const reportes = (ticket, extra = {}) => ({
  component: "api",
  requirement: "HU-012",
  ...extra,
  tags: ["HU-012", ticket, "reportes", ...(extra.tags ?? [])],
});
// HU-015 (BL-120 a BL-123): stock de la jornada y alertas de stock bajo, en
// stock.e2e-spec.ts.
const stock = (ticket, extra = {}) => ({
  component: "api",
  requirement: "HU-015",
  ...extra,
  tags: ["HU-015", ticket, "stock", ...(extra.tags ?? [])],
});
// HU-042 (BL-467): cola del KDS y límite de pedidos en preparación, en
// cola-kds.e2e-spec.ts.
const colaKds = (extra = {}) => ({
  component: "api",
  requirement: "HU-042",
  ...extra,
  tags: ["HU-042", "BL-467", "kds", ...(extra.tags ?? [])],
});
// BL-285 (BL-476): limpieza de los datos de prueba (ADR 0011).
const limpieza = (ticket, extra = {}) => ({
  component: "api",
  requirement: "BL-285",
  ...extra,
  tags: ["BL-285", ticket, "limpieza", ...(extra.tags ?? [])],
});
const DATOS_INTEGRACION = {
  55: {
    category: "Funcional",
    priority: "P2",
    component: "api",
    requirement: "HU-034",
    tags: ["HU-034", "BL-204"],
  },
  56: {
    category: "Seguridad",
    priority: "P1",
    component: "api",
    requirement: "HU-034",
    tags: ["HU-034", "BL-204", "seguridad"],
  },
  57: usuarios("BL-358", { category: "Funcional", priority: "P2" }),
  58: usuarios("BL-358", {
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "multi-tenant"],
  }),
  59: usuarios("BL-359", {
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad"],
  }),
  60: usuarios("BL-359", {
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "multi-tenant"],
  }),
  61: usuarios("BL-359", { category: "Funcional", priority: "P3" }),
  62: usuarios("BL-361", { category: "Funcional", priority: "P2" }),
  63: usuarios("BL-362", {
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "multi-tenant"],
  }),
  64: usuarios("BL-362", { category: "Funcional", priority: "P2" }),
  65: usuarios("BL-362", {
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "multi-tenant"],
  }),
  66: usuarios("BL-366", { category: "Funcional", priority: "P2" }),
  67: usuarios("BL-366", {
    category: "Funcional",
    priority: "P3",
    tags: ["integridad-datos"],
  }),
  68: usuarios("BL-366", { category: "Funcional", priority: "P3" }),
  69: usuarios("BL-367", {
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad"],
  }),
  70: usuarios("BL-367", {
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "multi-tenant"],
  }),
  71: usuarios("BL-368", { category: "Funcional", priority: "P3" }),
  72: usuarios("BL-369", {
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad"],
  }),
  73: usuarios("BL-369", {
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad"],
  }),
  74: usuarios("BL-382", { category: "Funcional", priority: "P2" }),
  75: usuarios("BL-382", {
    category: "Funcional",
    priority: "P1",
    tags: ["integridad-datos"],
  }),
  76: usuarios("BL-382", {
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad"],
  }),
  77: {
    category: "Seguridad",
    priority: "P1",
    component: "api",
    requirement: "BL-385",
    tags: ["BL-385", "seguridad"],
  },
  78: {
    category: "Seguridad",
    priority: "P1",
    component: "api",
    requirement: "BL-385",
    tags: ["BL-385", "seguridad"],
  },
  79: {
    category: "Seguridad",
    priority: "P1",
    component: "api",
    requirement: "BL-385",
    tags: ["BL-385", "seguridad"],
  },
  80: {
    category: "Seguridad",
    priority: "P1",
    component: "api",
    requirement: "BL-385",
    tags: ["BL-385", "seguridad", "multi-tenant"],
  },
  81: {
    category: "Seguridad",
    priority: "P2",
    component: "api",
    requirement: "BL-385",
    tags: ["BL-385", "seguridad"],
  },
  82: sesionMesa({ category: "Funcional", priority: "P2" }),
  83: sesionMesa({ category: "Performance", priority: "P1" }),
  84: sesionMesa({
    category: "Funcional",
    priority: "P1",
    tags: ["integridad-datos"],
  }),
  85: sesionMesa({
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "integridad-datos"],
  }),
  86: sesionMesa({
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad"],
  }),
  87: plataforma("BL-416", {
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "multi-tenant"],
  }),
  88: plataforma("BL-409", {
    category: "Funcional",
    priority: "P2",
    tags: ["integridad-datos"],
  }),
  89: plataforma("BL-411", { category: "Funcional", priority: "P2" }),
  90: plataforma("BL-413", {
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad"],
  }),
  91: plataforma("BL-414", {
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "multi-tenant"],
  }),
  92: plataforma("BL-414", {
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "multi-tenant"],
  }),
  93: plataforma("BL-418", {
    category: "Funcional",
    priority: "P1",
    tags: ["integridad-datos"],
  }),
  94: plataforma("BL-418", {
    category: "Funcional",
    priority: "P1",
    tags: ["integridad-datos", "seguridad"],
  }),
  95: pagosPendientes({ category: "Funcional", priority: "P1" }),
  96: pagosPendientes({
    category: "Funcional",
    priority: "P1",
    tags: ["idempotencia"],
  }),
  97: pagosPendientes({
    category: "Funcional",
    priority: "P2",
    tags: ["integridad-datos"],
  }),
  98: pagosPendientes({
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "multi-tenant"],
  }),
  99: cartaAdmin({ category: "Funcional", priority: "P2" }),
  100: cartaAdmin({ category: "Funcional", priority: "P2" }),
  101: cartaAdmin({ category: "Funcional", priority: "P2" }),
  102: cartaAdmin({
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad"],
  }),
  103: cartaAdmin({
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad"],
  }),
  104: cartaAdmin({
    category: "Seguridad",
    priority: "P1",
    tags: ["BL-53", "seguridad"],
  }),
  105: cartaAdmin({
    category: "Seguridad",
    priority: "P1",
    tags: ["BL-53", "seguridad"],
  }),
  106: cartaAdmin({
    category: "Funcional",
    priority: "P1",
    tags: ["BL-53", "integridad-datos"],
  }),
  107: cartaAdmin({
    category: "Funcional",
    priority: "P1",
    tags: ["BL-53", "integridad-datos"],
  }),
  108: cartaAdmin({ category: "Performance", priority: "P2" }),
  109: auditoria({ category: "Funcional", priority: "P1" }),
  110: auditoria({
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "integridad-datos"],
  }),
  111: auditoria({
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "multi-tenant"],
  }),
  112: auditoria({
    category: "Seguridad",
    priority: "P2",
    tags: ["seguridad"],
  }),
  113: cobroEfectivo({ category: "Funcional", priority: "P1" }),
  114: cobroEfectivo({
    category: "Funcional",
    priority: "P1",
    tags: ["idempotencia"],
  }),
  115: cobroEfectivo({
    category: "Funcional",
    priority: "P1",
    tags: ["concurrencia", "integridad-datos"],
  }),
  116: cobroEfectivo({ category: "Funcional", priority: "P2" }),
  117: cobroEfectivo({
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad"],
  }),
  118: solicitudEfectivo({ category: "Funcional", priority: "P1" }),
  119: solicitudEfectivo({
    category: "Funcional",
    priority: "P1",
    tags: ["integridad-datos"],
  }),
  120: solicitudEfectivo({ category: "Funcional", priority: "P2" }),
  121: solicitudEfectivo({
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "qr"],
  }),
  122: pedidoMozo({ category: "Funcional", priority: "P1", tags: ["BL-201"] }),
  123: pedidoMozo({
    category: "Funcional",
    priority: "P1",
    tags: ["idempotencia"],
  }),
  124: pedidoMozo({ category: "Funcional", priority: "P1", tags: ["HU-017"] }),
  125: pedidoMozo({
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad"],
  }),
  126: gestionCarta("BL-395", {
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad"],
  }),
  127: gestionCarta("BL-394", {
    category: "Funcional",
    priority: "P1",
    tags: ["concurrencia"],
  }),
  128: gestionCarta("BL-397", {
    category: "Funcional",
    priority: "P1",
    tags: ["pedidos", "integridad-datos"],
  }),
  129: gestionCarta("BL-394", {
    category: "Funcional",
    priority: "P1",
    tags: ["integridad-datos"],
  }),
  130: gestionCarta("BL-399", {
    category: "Funcional",
    priority: "P2",
    tags: ["concurrencia"],
  }),
  131: gestionCarta("BL-402", {
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "multi-tenant"],
  }),
  132: configuracionEstablecimiento({
    category: "Funcional",
    priority: "P1",
    tags: ["auditoria", "pagos"],
  }),
  133: configuracionEstablecimiento({
    category: "Funcional",
    priority: "P1",
    tags: ["auditoria", "integridad-datos"],
  }),
  134: configuracionEstablecimiento({
    category: "Funcional",
    priority: "P2",
    tags: ["integridad-datos"],
  }),
  135: configuracionEstablecimiento({
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad"],
  }),
  136: avisoEfectivo({
    category: "Funcional",
    priority: "P1",
    tags: ["multi-tenant"],
  }),
  137: avisoEfectivo({
    category: "Funcional",
    priority: "P1",
    tags: ["websocket", "reconexion"],
  }),
  // BL-460: el KDS de Cocina no recibe los avisos del salón.
  163: avisoEfectivo({
    category: "Seguridad",
    priority: "P1",
    tags: ["BL-460", "seguridad", "websocket"],
  }),
  // HU-037 (BL-207): rebaja de IVA por pago electrónico (Ley 17.934).
  138: {
    category: "Funcional",
    component: "api",
    requirement: "HU-037",
    priority: "P1",
    tags: ["HU-037", "BL-207", "pagos", "cfe"],
  },
  // HU-036 (BL-206): privacidad y datos personales (Ley 18.331).
  139: {
    category: "Seguridad",
    component: "api",
    requirement: "HU-036",
    priority: "P2",
    tags: ["HU-036", "BL-206", "privacidad", "multi-tenant"],
  },
  // HU-009 (BL-453): e-Factura con RUT y razón social, consentimiento y
  // anonimización.
  140: {
    category: "Seguridad",
    component: "api",
    requirement: "HU-009",
    priority: "P1",
    tags: ["HU-009", "BL-453", "cfe", "privacidad"],
  },
  141: {
    category: "Seguridad",
    component: "api",
    requirement: "HU-009",
    priority: "P1",
    tags: ["HU-009", "BL-453", "privacidad", "auditoria"],
  },
  // HU-009 (BL-455): estado de los CFE ante la DGI y listado del admin.
  142: {
    category: "Funcional",
    component: "api",
    requirement: "HU-009",
    priority: "P1",
    tags: ["HU-009", "BL-455", "BL-471", "cfe", "multi-tenant"],
  },
  143: {
    category: "Seguridad",
    component: "api",
    requirement: "HU-009",
    priority: "P1",
    tags: ["HU-009", "BL-455", "cfe", "multi-tenant"],
  }, // HU-012 (BL-108): dashboard de reportes de ventas.
  144: reportes("BL-108", { category: "Funcional", priority: "P1" }),
  145: reportes("BL-108", { category: "Funcional", priority: "P1" }),
  146: reportes("BL-110", { category: "Seguridad", priority: "P1" }),
  147: reportes("BL-110", { category: "Seguridad", priority: "P1" }),
  148: reportes("BL-109", { category: "Seguridad", priority: "P1" }),
  149: reportes("BL-109", { category: "Funcional", priority: "P2" }),
  150: reportes("BL-219", {
    category: "Funcional",
    priority: "P1",
    tags: ["integridad-datos"],
  }),
  151: reportes("BL-110", {
    category: "Seguridad",
    priority: "P1",
    tags: ["multi-tenant"],
  }),
  152: reportes("BL-109", { category: "Performance", priority: "P1" }),
  // HU-015 (BL-120): stock de la jornada y alertas de stock bajo.
  153: stock("BL-120", { category: "Funcional", priority: "P1" }),
  154: stock("BL-121", { category: "Funcional", priority: "P2" }),
  155: stock("BL-122", { category: "Seguridad", priority: "P1" }),
  156: stock("BL-122", { category: "Seguridad", priority: "P1" }),
  157: stock("BL-121", { category: "Performance", priority: "P1" }),
  158: stock("BL-121", { category: "Funcional", priority: "P1" }),
  159: stock("BL-121", {
    category: "Funcional",
    priority: "P1",
    tags: ["integridad-datos", "concurrencia"],
  }),
  160: stock("BL-122", {
    category: "Seguridad",
    priority: "P1",
    tags: ["multi-tenant"],
  }),
  // HU-023 (BL-96): conciliación de CFE pendientes.
  161: {
    category: "Funcional",
    component: "api",
    requirement: "HU-023",
    priority: "P1",
    tags: ["HU-023", "BL-96", "cfe", "resiliencia"],
  },
  162: {
    category: "Seguridad",
    component: "api",
    requirement: "HU-023",
    priority: "P1",
    tags: ["HU-023", "BL-96", "cfe", "multi-tenant", "auditoria"],
  },
  // HU-042 (BL-467): cola del KDS.
  164: colaKds({
    category: "Funcional",
    priority: "P1",
    tags: ["concurrencia", "integridad-datos"],
  }),
  165: colaKds({ category: "Funcional", priority: "P1" }),
  166: colaKds({
    category: "Funcional",
    priority: "P2",
    tags: ["compatibilidad"],
  }),
  167: colaKds({
    category: "Seguridad",
    priority: "P1",
    tags: ["multi-tenant", "RD.07"],
  }),
  // BL-285 (BL-476): limpieza de los datos de prueba.
  168: limpieza("BL-475", {
    category: "Funcional",
    priority: "P2",
    tags: ["auditoria"],
  }),
  169: limpieza("BL-479", { category: "Funcional", priority: "P2" }),
  170: limpieza("BL-480", { category: "Funcional", priority: "P2" }),
  171: limpieza("BL-481", {
    category: "Funcional",
    priority: "P2",
    tags: ["keycloak"],
  }),
  172: limpieza("BL-475", { category: "Seguridad", priority: "P1" }),
  173: limpieza("BL-482", {
    category: "Funcional",
    priority: "P2",
    tags: ["plataforma", "keycloak"],
  }),
  174: limpieza("BL-475", {
    category: "Seguridad",
    priority: "P1",
    tags: ["configuracion-entorno"],
  }),
  // HU-009 (BL-454): PDF del comprobante, a pedido.
  175: {
    category: "Seguridad",
    component: "api",
    requirement: "HU-009",
    priority: "P1",
    tags: ["HU-009", "BL-454", "cfe", "multi-tenant"],
  },
  // HU-009 (BL-454): copia del PDF del CFE en S3 con su SHA-256.
  176: {
    category: "Funcional",
    component: "api",
    requirement: "HU-009",
    priority: "P1",
    tags: ["HU-009", "BL-454", "cfe", "s3", "multi-tenant"],
  },
  177: cobroPos({
    category: "Funcional",
    priority: "P1",
    tags: ["idempotencia", "multi-tenant", "auditoria"],
  }),
  178: cobroPos({ category: "Seguridad", priority: "P1", tags: ["seguridad"] }),
  179: cancelacion({
    category: "Funcional",
    priority: "P1",
    tags: ["mercadopago", "stock", "multi-tenant", "auditoria"],
  }),
  180: cancelacion({
    category: "Funcional",
    priority: "P1",
    tags: ["mercadopago", "resiliencia"],
  }),
  181: cancelacion({
    category: "Funcional",
    priority: "P1",
    tags: ["efectivo"],
  }),
  182: cancelacion({
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad"],
  }),
  183: sincronizacionPos({
    category: "Funcional",
    priority: "P1",
    tags: ["outbox", "multi-tenant", "RD.07"],
  }),
  184: sincronizacionPos({
    category: "Funcional",
    priority: "P1",
    tags: ["resiliencia", "reintentos"],
  }),
  185: sincronizacionPos({
    category: "Funcional",
    priority: "P1",
    tags: ["HU-024", "cancelacion"],
  }),
  186: sincronizacionPos({
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "auditoria"],
  }),
  // HU-011 (BL-489): ventas hechas en el POS, traídas al dashboard.
  187: sincronizacionPos({
    category: "Funcional",
    priority: "P1",
    tags: ["BL-489", "HU-012", "dashboard", "multi-tenant"],
  }),
  188: sincronizacionPos({
    category: "Funcional",
    priority: "P1",
    tags: ["BL-489", "resiliencia"],
  }),
  189: sincronizacionPos({
    category: "Seguridad",
    priority: "P2",
    tags: ["BL-489", "seguridad"],
  }),
  // BL-501 (bug): cancelar un pedido que todavía no se cobró.
  190: pedidoMozo({
    category: "Funcional",
    priority: "P1",
    tags: ["BL-501", "bug", "cancelacion", "auditoria"],
  }),
  191: pedidoMozo({
    category: "Seguridad",
    priority: "P1",
    tags: ["BL-501", "bug", "seguridad"],
  }),
  // HU-038 (BL-506): umbrales de espera del KDS configurables por local, en
  // configuracion-establecimiento.e2e-spec.ts.
  192: configuracionEstablecimiento({
    category: "Funcional",
    priority: "P2",
    requirement: "HU-038",
    tags: ["HU-038", "BL-506", "kds", "auditoria"],
  }),
  193: configuracionEstablecimiento({
    category: "Funcional",
    priority: "P2",
    requirement: "HU-038",
    tags: ["HU-038", "BL-506", "kds", "validacion"],
  }),
  // HU-022 (BL-496): propinas del reporte de ventas, en
  // reportes.e2e-spec.ts.
  194: {
    component: "api",
    requirement: "HU-022",
    category: "Funcional",
    priority: "P1",
    tags: ["HU-022", "BL-496", "reportes", "propina"],
  },
  // HU-017 (bug BL-509): estado de la mesa con varios cobros, en
  // sesion-mesa.e2e-spec.ts.
  195: sesionMesa({
    category: "Funcional",
    priority: "P1",
    tags: ["BL-509", "bug", "pagos", "integridad-datos"],
  }),
  196: sesionMesa({
    category: "Funcional",
    priority: "P1",
    tags: ["BL-509", "bug", "pagos", "integridad-datos"],
  }),
  197: sesionMesa({
    category: "Funcional",
    priority: "P1",
    tags: ["BL-509", "bug", "pagos"],
  }),
  198: sesionMesa({
    category: "Funcional",
    priority: "P1",
    tags: ["BL-509", "bug", "pagos", "concurrencia"],
  }),
  // HU-040 (BL-210): pedidos para retirar.
  199: retiro({
    category: "Funcional",
    priority: "P1",
    tags: ["kds", "privacidad", "multi-tenant"],
  }),
  200: retiro({
    category: "Funcional",
    priority: "P1",
    tags: ["configuracion", "horario"],
  }),
  201: retiro({
    category: "Seguridad",
    priority: "P1",
    tags: ["privacidad", "ley-18331", "auditoria"],
  }),
  202: retiro({
    category: "Seguridad",
    priority: "P1",
    tags: ["kds", "seguridad", "RD.06"],
  }),
  // BL-502: «Mis pedidos» en la mesa y acceso solo en la sesión abierta.
  203: sesionMesa({
    requirement: "HU-006",
    category: "Funcional",
    priority: "P1",
    tags: ["BL-502", "bug", "mis-pedidos", "RD.05"],
  }),
  204: sesionMesa({
    requirement: "HU-006",
    category: "Seguridad",
    priority: "P1",
    tags: ["BL-502", "bug", "mis-pedidos", "RD.05"],
  }),
  205: sesionMesa({
    requirement: "HU-006",
    category: "Seguridad",
    priority: "P1",
    tags: ["BL-502", "bug", "RD.05"],
  }),
  // BL-518: aviso al comensal cuando el mozo cierra la mesa.
  206: sesionMesa({
    category: "Funcional",
    priority: "P1",
    tags: ["BL-518", "bug", "websocket"],
  }),
  207: sesionMesa({
    category: "Seguridad",
    priority: "P1",
    tags: ["BL-518", "bug", "websocket", "RD.05"],
  }),
  // BL-472 (HU-042): cola del KDS sugerida en el alta de un establecimiento,
  // en plataforma.e2e-spec.ts.
  208: {
    component: "plataforma",
    requirement: "HU-042",
    category: "Funcional",
    priority: "P3",
    tags: ["HU-042", "BL-472", "plataforma", "kds", "cola"],
  },
  209: {
    component: "plataforma",
    requirement: "HU-042",
    category: "Funcional",
    priority: "P3",
    tags: ["HU-042", "BL-472", "plataforma", "kds", "cola", "validacion"],
  },
  // HU-043 (BL-531): plantilla de marca del local, en
  // configuracion-establecimiento.e2e-spec.ts.
  217: configuracionEstablecimiento({
    category: "Funcional",
    priority: "P3",
    requirement: "HU-043",
    tags: ["HU-043", "BL-531", "marca", "auditoria", "validacion"],
  }),
  // HU-043 (BL-532): el logo tiene que ser un logo publicado del tenant.
  218: configuracionEstablecimiento({
    category: "Seguridad",
    priority: "P2",
    requirement: "HU-043",
    tags: ["HU-043", "BL-532", "marca", "imagenes", "validacion"],
  }),
  // HU-043 (BL-561): nombre y dirección del local desde Configuración.
  219: configuracionEstablecimiento({
    category: "Funcional",
    priority: "P2",
    requirement: "HU-043",
    tags: ["HU-043", "BL-561", "marca", "auditoria", "menu"],
  }),
  // HU-043 (BL-562): la portada tiene que ser una portada publicada del tenant.
  220: configuracionEstablecimiento({
    category: "Seguridad",
    priority: "P2",
    requirement: "HU-043",
    tags: ["HU-043", "BL-562", "marca", "imagenes", "validacion"],
  }),
  // HU-033 (BL-203): pago por link.
  210: linkPago({
    category: "Funcional",
    priority: "P1",
    tags: ["mercadopago", "webhook"],
  }),
  211: linkPago({
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "vencimiento"],
  }),
  212: linkPago({
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "vencimiento", "HU-032"],
  }),
  213: linkPago({
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "auditoria", "RD.05"],
  }),
  214: linkPago({
    category: "Seguridad",
    priority: "P2",
    tags: ["seguridad", "roles"],
  }),
  215: linkPago({
    category: "Funcional",
    priority: "P2",
    tags: ["concurrencia", "varios-colaboradores"],
  }),
  216: linkPago({
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "privacidad", "rate-limiting", "Ley-18331"],
  }),
  // HU-044 (BL-537): «Sugerencia del local».
  221: sugerenciaLocal({
    category: "Funcional",
    priority: "P2",
    tags: ["auditoria", "menu-publico"],
  }),
  222: sugerenciaLocal({
    category: "Seguridad",
    priority: "P2",
    tags: ["seguridad", "roles"],
  }),
  // HU-045 (BL-543): insignia «Más pedido».
  223: masPedido({
    category: "Funcional",
    priority: "P1",
    tags: ["ranking", "resumen-platos", "RLS"],
  }),
  224: masPedido({
    category: "Funcional",
    priority: "P2",
    tags: ["validacion"],
  }),
  // HU-046 (BL-544): complementos antes de pagar.
  225: complementos("BL-551", {
    category: "Funcional",
    priority: "P1",
    tags: ["carta", "auditoria", "validacion"],
  }),
  226: complementos("BL-551", {
    category: "Seguridad",
    priority: "P2",
    tags: ["seguridad", "roles"],
  }),
  227: complementos("BL-552", {
    category: "Funcional",
    priority: "P1",
    tags: ["reglas-de-asociacion", "job", "RLS"],
  }),
  228: complementos("BL-552", {
    category: "Funcional",
    priority: "P1",
    tags: ["menu-publico", "privacidad", "rate-limiting"],
  }),
  229: complementos("BL-554", {
    category: "Funcional",
    priority: "P2",
    tags: ["reportes", "privacidad", "RLS"],
  }),
  // HU-051 (BL-563): sello de pago seguro, en tarjetas-aceptadas.e2e-spec.ts.
  233: {
    component: "api",
    requirement: "HU-051",
    category: "Funcional",
    priority: "P3",
    tags: ["HU-051", "BL-563", "pago", "mercado-pago", "cache"],
  },
  // HU-050 (BL-558): valoración privada del pedido, en valoraciones.e2e-spec.ts.
  234: {
    component: "api",
    requirement: "HU-050",
    category: "Funcional",
    priority: "P3",
    tags: ["HU-050", "BL-558", "valoracion", "privacidad", "RLS"],
  },
  // HU-052 (BL-578): token de invitado del comensal, en
  // token-invitado.e2e-spec.ts.
  235: tokenInvitado({ category: "Seguridad", priority: "P1" }),
  236: tokenInvitado({
    category: "Seguridad",
    priority: "P1",
    tags: ["roles"],
  }),
  237: tokenInvitado({
    category: "Seguridad",
    priority: "P1",
    tags: ["jwt", "validacion"],
  }),
  // HU-052 (BL-579): /auth/comensal con el emisor api, en
  // auth-comensal-api.e2e-spec.ts.
  238: tokenInvitado({
    category: "Seguridad",
    priority: "P1",
    tags: ["BL-579", "emision"],
  }),
  // HU-052 (BL-580): el token de invitado atado a su canal, en
  // token-invitado-canal.e2e-spec.ts.
  239: tokenInvitado({
    category: "Seguridad",
    priority: "P1",
    tags: ["BL-580", "canal", "mesa"],
  }),
  240: tokenInvitado({
    category: "Seguridad",
    priority: "P1",
    tags: ["BL-580", "canal", "mesa", "revocacion"],
  }),
  241: tokenInvitado({
    category: "Seguridad",
    priority: "P1",
    tags: ["BL-580", "canal", "link-pago"],
  }),
  242: tokenInvitado({
    category: "Seguridad",
    priority: "P1",
    tags: ["BL-580", "canal", "retiro"],
  }),
  // BL-371: desbloquear una cuenta bloqueada por intentos fallidos, en
  // usuarios.e2e-spec.ts.
  243: usuarios("BL-371", {
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "fuerza-bruta"],
  }),
  244: usuarios("BL-371", {
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "multi-tenant"],
  }),
  // HU-010 (BL-112): bot de WhatsApp, en whatsapp.e2e-spec.ts.
  245: whatsapp({
    category: "Funcional",
    priority: "P1",
    tags: ["pedidos", "link-de-pago", "idempotencia"],
  }),
  246: whatsapp({
    category: "Seguridad",
    priority: "P1",
    tags: ["multi-tenant", "rls", "webhook"],
  }),
  // BL-604: avisos por WhatsApp de pago aprobado y pedido listo.
  247: whatsapp({
    category: "Funcional",
    priority: "P1",
    tags: ["BL-604", "avisos", "codigo-de-retiro"],
  }),
  // BL-613: número del bot en Configuración y enlace del menú para retirar.
  248: whatsapp({
    category: "Funcional",
    priority: "P2",
    tags: ["BL-613", "configuracion", "auditoria", "menu-publico"],
  }),
  // BL-615: cambiar el rol reemplaza el de Keycloak, no lo suma.
  249: usuarios("BL-615", {
    category: "Seguridad",
    priority: "P1",
    tags: ["seguridad", "roles"],
  }),
  // BL-624: repetir el alta con el mismo RUT no suma usuarios.
  250: plataforma("BL-624", {
    requirement: "HU-027",
    category: "Funcional",
    priority: "P2",
    tags: ["HU-027", "integridad-datos"],
  }),
};
/**
 * BL-435: datos de los E2E TC-E-017 en adelante, con los criterios de
 * Mapeo-Test-Cases-Kiwi-TCMS-E2E.md: Requirement con la HU (o el ticket
 * principal si no tiene HU), Component por la pantalla o el actor que
 * prueba, Category `Accesibilidad` para los de axe, tags en minúscula salvo
 * HU-XXX y BL-XXX. TC-E-001 a 016 ya estaban cargados a mano.
 */
const e2e = (component, requirement, extra = {}) => ({
  component,
  requirement,
  ...extra,
  tags: [requirement, "e2e", ...(extra.tags ?? [])],
});
const axe = ["axe-core", "wcag2aa"];
const DATOS_E2E = {
  17: e2e("comensal", "HU-003", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-309", "BL-311"],
  }),
  18: e2e("kds", "HU-003", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-309", "BL-204"],
  }),
  19: e2e("comensal", "HU-034", {
    category: "Seguridad",
    priority: "P2",
    tags: ["BL-204", "seguridad"],
  }),
  20: e2e("mesas", "HU-028", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-173", "integridad-datos"],
  }),
  21: e2e("mesas", "HU-028", {
    category: "Seguridad",
    priority: "P2",
    tags: ["BL-173", "seguridad"],
  }),
  22: e2e("mesas", "HU-028", {
    category: "Accesibilidad",
    priority: "P2",
    tags: ["BL-330", ...axe],
  }),
  23: e2e("keycloak", "BL-342", {
    category: "Accesibilidad",
    priority: "P2",
    tags: ["BL-351", "cross-browser", ...axe],
  }),
  24: e2e("keycloak", "BL-342", {
    category: "Accesibilidad",
    priority: "P2",
    tags: ["BL-345", "cross-browser", ...axe],
  }),
  25: e2e("keycloak", "BL-342", {
    category: "Funcional",
    priority: "P3",
    tags: ["BL-351", "teclado"],
  }),
  26: e2e("keycloak", "BL-342", { category: "Funcional", priority: "P3" }),
  27: e2e("comensal", "BL-352", {
    category: "Funcional",
    priority: "P2",
    tags: ["cross-browser"],
  }),
  28: e2e("comensal", "BL-352", {
    category: "Funcional",
    priority: "P2",
    tags: ["cross-browser", "responsive"],
  }),
  29: e2e("comensal", "BL-352", {
    category: "Funcional",
    priority: "P3",
    tags: ["cross-browser", "responsive"],
  }),
  30: e2e("comensal", "BL-352", {
    category: "Accesibilidad",
    priority: "P2",
    tags: ["cross-browser", ...axe],
  }),
  31: e2e("keycloak", "HU-013", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-358"],
  }),
  32: e2e("keycloak", "HU-013", {
    category: "Seguridad",
    priority: "P1",
    tags: ["BL-359", "seguridad"],
  }),
  33: e2e("keycloak", "HU-013", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-362", "BL-366"],
  }),
  34: e2e("keycloak", "HU-013", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-361"],
  }),
  35: e2e("keycloak", "HU-013", {
    category: "Seguridad",
    priority: "P1",
    tags: ["BL-367", "seguridad"],
  }),
  36: e2e("keycloak", "HU-013", {
    category: "Seguridad",
    priority: "P1",
    tags: ["BL-369", "seguridad"],
  }),
  37: e2e("keycloak", "HU-013", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-382", "integridad-datos"],
  }),
  38: e2e("keycloak", "HU-013", {
    category: "Accesibilidad",
    priority: "P2",
    tags: ["BL-357", ...axe],
  }),
  39: e2e("comensal", "HU-007", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-311", "pagos", "integridad-datos"],
  }),
  // Gestión de establecimientos (BL-404, HU-041).
  40: e2e("plataforma", "HU-041", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-404", "BL-406"],
  }),
  41: e2e("plataforma", "HU-041", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-404", "BL-411"],
  }),
  42: e2e("plataforma", "HU-041", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-404", "BL-412"],
  }),
  43: e2e("plataforma", "HU-041", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-404", "BL-413"],
  }),
  44: e2e("plataforma", "HU-041", {
    category: "Accesibilidad",
    priority: "P1",
    tags: ["BL-404", "BL-416", "responsive", ...axe],
  }),
  45: e2e("plataforma", "HU-041", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-404", "BL-418", "integridad-datos"],
  }),
  46: e2e("mozo", "HU-031", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-201", "pagos"],
  }),
  47: e2e("comensal", "HU-031b", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-442", "pagos"],
  }),
  48: e2e("comensal", "HU-031b", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-442", "pagos"],
  }),
  49: e2e("mozo", "HU-039", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-209", "pedidos"],
  }),
  // BL-402 (BL-392): Gestión de Carta en /admin/menu.
  50: e2e("carta", "HU-005", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-392", "BL-398"],
  }),
  51: e2e("carta", "HU-005", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-392", "BL-394", "integridad-datos"],
  }),
  52: e2e("carta", "HU-005", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-392", "BL-398"],
  }),
  53: e2e("carta", "HU-005", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-392", "BL-399"],
  }),
  54: e2e("carta", "HU-005", {
    category: "Seguridad",
    priority: "P1",
    tags: ["BL-392", "BL-395", "seguridad"],
  }),
  55: e2e("carta", "HU-005", {
    category: "Accesibilidad",
    priority: "P1",
    tags: ["BL-392", "BL-402", "responsive", ...axe],
  }),
  // BL-452: medios de pago del comensal según la configuración (HU-020).
  56: e2e("comensal", "HU-020", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-452", "pagos"],
  }),
  57: e2e("comensal", "HU-020", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-452", "pagos"],
  }),
  58: e2e("comensal", "HU-020", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-452", "pagos"],
  }),
  // BL-448: retomar el pago al recargar y aviso de efectivo en el KDS.
  59: e2e("comensal", "HU-031b", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-448", "pagos"],
  }),
  60: e2e("comensal", "HU-007", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-448", "pagos", "seguridad"],
  }),
  61: e2e("kds", "HU-031b", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-448", "pagos"],
  }),
  // HU-036 (BL-206): política de privacidad.
  62: e2e("comensal", "HU-036", {
    category: "Seguridad",
    priority: "P2",
    tags: ["BL-206", "privacidad"],
  }),
  // HU-009 (BL-453): e-Factura desde la pantalla de pago.
  63: e2e("comensal", "HU-009", {
    category: "Seguridad",
    priority: "P1",
    tags: ["BL-453", "privacidad", "cfe"],
  }),
  64: e2e("comensal", "HU-009", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-453", "cfe"],
  }),
  // HU-009 (BL-455): comprobantes del administrador.
  65: e2e("admin", "HU-009", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-455", "cfe", ...axe],
  }), // HU-012 (BL-108): dashboard de reportes del administrador.
  66: e2e("admin", "HU-012", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-108", "reportes", ...axe],
  }),
  67: e2e("admin", "HU-012", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-108", "reportes"],
  }),
  68: e2e("admin", "HU-012", {
    category: "Seguridad",
    priority: "P1",
    tags: ["BL-108", "BL-110", "reportes"],
  }),
  // HU-015 (BL-120): stock de la jornada y campana de alertas.
  69: e2e("admin", "HU-015", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-120", "BL-121", "stock", ...axe],
  }),
  70: e2e("admin", "HU-015", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-120", "stock", "accesibilidad"],
  }),
  71: e2e("admin", "HU-015", {
    category: "Seguridad",
    priority: "P1",
    tags: ["BL-122", "stock"],
  }),
  // HU-023 (BL-96): pendientes de emisión de comprobantes.
  72: e2e("admin", "HU-023", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-96", "cfe", ...axe],
  }),
  // HU-019 (BL-441): alertas del mozo en la campana y en la pantalla
  // Alertas. Antes eran TC-E-069 y 070 (BL-512 los renumeró).
  73: e2e("admin", "HU-019", {
    category: "Accesibilidad",
    priority: "P1",
    tags: ["BL-441", "alertas", ...axe],
  }),
  74: e2e("admin", "HU-019", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-441", "alertas"],
  }),
  // BL-473: pantalla de Configuración responsive y accesible.
  75: e2e("admin", "HU-020", {
    category: "Accesibilidad",
    priority: "P2",
    tags: ["BL-473", "configuracion", ...axe],
  }),
  76: e2e("admin", "HU-020", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-473", "configuracion", "responsive", "mobile"],
  }),
  // BL-474: pantalla de Stock de la jornada responsive y accesible.
  77: e2e("admin", "HU-015", {
    category: "Accesibilidad",
    priority: "P2",
    tags: ["BL-474", "stock", ...axe],
  }),
  78: e2e("admin", "HU-015", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-474", "stock", "responsive", "mobile"],
  }),
  // HU-009 (BL-454): PDF del comprobante desde Comprobantes.
  79: e2e("admin", "HU-009", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-454", "cfe"],
  }),
  // HU-007b (BL-80): cobro con el POS del local.
  80: e2e("mozo", "HU-007b", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-80", "pagos", "pos", ...axe],
  }),
  // HU-024 (BL-104): cancelación de un pedido pagado desde el KDS.
  81: e2e("mozo", "HU-024", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-104", "pagos", ...axe],
  }),
  // HU-007b (BL-485): cobro con el POS al confirmar el pedido del mozo.
  82: e2e("mozo", "HU-007b", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-485", "BL-209", "pagos", "pos", ...axe],
  }),
  // HU-011 (BL-488): ventas al POS del local desde /admin/pos.
  83: e2e("admin", "HU-011", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-488", "BL-100", "pos", ...axe],
  }),
  // BL-500 (bug): el panel del administrador no se desplaza entero.
  84: e2e("admin", "HU-012", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-500", "bug", "regresion"],
  }),
  // BL-501 (bug): el mozo cancela un pedido antes de cobrarlo.
  85: e2e("mozo", "HU-039", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-501", "BL-209", "bug", "cancelacion", ...axe],
  }),
  86: e2e("mozo", "HU-039", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-501", "BL-201", "bug", "cancelacion"],
  }),
  // HU-038 (BL-505): tiempo de espera e indicador de conexión del KDS, en
  // kds/espera-conexion-kds.spec.ts.
  87: e2e("kds", "HU-038", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-208", "BL-503", "kds", "tiempo-espera"],
  }),
  88: e2e("kds", "HU-038", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-208", "BL-504", "kds", "conexion", "tiempo-real"],
  }),
  89: e2e("kds", "HU-038", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-208", "BL-504", "kds", "conexion"],
  }),
  90: e2e("kds", "HU-038", {
    category: "Accesibilidad",
    priority: "P2",
    tags: ["BL-208", "BL-503", "BL-504", "kds", ...axe],
  }),
  // HU-038 (BL-510): monitor de Cocina, en kds/monitor-cocina.spec.ts.
  91: e2e("kds", "HU-038", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-208", "BL-510", "kds", "monitor", "tiempo-real"],
  }),
  92: e2e("kds", "HU-038", {
    category: "Accesibilidad",
    priority: "P2",
    tags: ["BL-208", "BL-510", "kds", "monitor", ...axe],
  }),
  // HU-022 (BL-496): propina en el pago, en los cobros del mozo y en los
  // reportes, en admin/propina.spec.ts.
  93: e2e("mozo", "HU-022", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-496", "BL-495", "pagos", "propina", "efectivo"],
  }),
  94: e2e("mozo", "HU-022", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-496", "BL-495", "pagos", "propina", "pos"],
  }),
  95: e2e("admin", "HU-022", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-496", "reportes", "propina"],
  }),
  96: e2e("comensal", "HU-022", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-496", "BL-495", "pagos", "propina", "tarjeta"],
  }),
  97: e2e("comensal", "HU-022", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-496", "BL-495", "propina"],
  }),
  // HU-040 (BL-210): pedido para retirar con código.
  98: e2e("comensal", "HU-040", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-210", "kds", "websocket"],
  }),
  99: e2e("kds", "HU-040", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-210", "efectivo", ...axe],
  }),
  // BL-470: «Ir a cobrar» desde el aviso de efectivo de las alertas, en
  // admin/ir-a-cobrar.spec.ts. TC-E-098 y 099 ya son de HU-040.
  100: e2e("mozo", "HU-031b", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-470", "BL-441", "alertas", "pagos", "efectivo", ...axe],
  }),
  101: e2e("mozo", "HU-031b", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-470", "alertas", "pagos"],
  }),
  // BL-502: «Mis pedidos» en la mesa y «Gracias por tu compra».
  102: e2e("comensal", "HU-006", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-502", "bug", "mis-pedidos", "websocket", ...axe],
  }),
  103: e2e("comensal", "HU-006", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-502", "bug", "gracias", ...axe],
  }),
  // BL-518: la carta se entera de que el mozo cerró la mesa.
  104: e2e("comensal", "HU-017", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-518", "bug", "websocket", ...axe],
  }),
  // BL-519: en el celular el carrito es una barra y el detalle, una hoja.
  105: e2e("comensal", "HU-003", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-519", "bug", "carrito", "responsive"],
  }),
  106: e2e("comensal", "HU-003", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-519", "bug", "carrito", "responsive", ...axe],
  }),
  107: e2e("comensal", "HU-003", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-519", "bug", "carrito", "responsive"],
  }),
  // BL-520: pantalla de Inicio del administrador y del mozo.
  108: e2e("admin", "HU-012", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-520", "inicio", ...axe],
  }),
  109: e2e("mozo", "HU-028", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-520", "inicio", "roles", ...axe],
  }),
  110: e2e("mozo", "HU-028", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-520", "inicio", "resiliencia"],
  }),
  111: e2e("mozo", "HU-028", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-520", "inicio", "responsive"],
  }),
  // HU-033 (BL-203): pago por link, en admin/link-pago.spec.ts.
  112: e2e("mozo", "HU-033", {
    category: "Funcional",
    priority: "P1",
    tags: ["BL-203", "link-de-pago", "responsive", ...axe],
  }),
  113: e2e("mozo", "HU-033", {
    category: "Seguridad",
    priority: "P2",
    tags: ["BL-203", "link-de-pago"],
  }),
  // BL-602: el link de pago en una PC (dos columnas a todo el ancho).
  130: e2e("comensal", "HU-033", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-602", "link-de-pago", "responsive", ...axe],
  }),
  // HU-010 (BL-613): «¿Preferís pedir por WhatsApp?» en el menú para
  // retirar, en comensal/pedir-por-whatsapp.spec.ts.
  131: e2e("comensal", "HU-010", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-613", "whatsapp", "retiro", "configuracion", ...axe],
  }),
  // HU-043 (BL-535): marca propia del local, en admin/marca.spec.ts
  // (114 y 115) y admin/configuracion-pantalla.spec.ts (116).
  114: e2e("admin", "HU-043", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-533", "BL-534", "marca", "teclado", "imagenes"],
  }),
  115: e2e("admin", "HU-043", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-561", "BL-562", "marca", "imagenes"],
  }),
  116: e2e("admin", "HU-043", {
    category: "Accesibilidad",
    priority: "P2",
    tags: ["BL-533", "marca", "responsive", ...axe],
  }),
  // HU-044 (BL-537): «Sugerencia del local», en admin/gestion-carta.spec.ts.
  117: e2e("carta", "HU-044", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-537", "roles", "responsive", ...axe],
  }),
  // HU-045 (BL-543): insignia «Más pedido», en comensal/mas-pedido.spec.ts.
  118: e2e("comensal", "HU-045", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-549", "pago", "responsive", ...axe],
  }),
  // BL-378: revisar el pedido antes de confirmar, en
  // comensal/revisar-pedido.spec.ts.
  119: e2e("comensal", "HU-003", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-378", "carrito", "pago", "responsive", ...axe],
  }),
  120: e2e("comensal", "HU-003", {
    category: "Funcional",
    priority: "P3",
    tags: ["BL-378", "carrito", "responsive"],
  }),
  121: e2e("comensal", "HU-003", {
    category: "Funcional",
    priority: "P3",
    tags: ["BL-378", "carrito", ...axe],
  }),
  // HU-046 (BL-544): complementos antes de pagar.
  122: e2e("admin", "HU-046", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-551", "carta", "validacion", ...axe],
  }),
  123: e2e("comensal", "HU-046", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-553", "carrito", "responsive", ...axe],
  }),
  124: e2e("comensal", "HU-046", {
    category: "Funcional",
    priority: "P3",
    tags: ["BL-553", "carrito", ...axe],
  }),
  // BL-570: la carta abierta se entera de un plato agotado al volver a la
  // pestaña.
  125: e2e("comensal", "HU-001", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-570", "stock", "tiempo-real"],
  }),
  // HU-051 (BL-563): sello de pago seguro.
  126: e2e("comensal", "HU-051", {
    category: "Funcional",
    priority: "P3",
    tags: ["BL-563", "pago", "responsive", ...axe],
  }),
  // HU-050 (BL-558): valoración privada del pedido.
  127: e2e("comensal", "HU-050", {
    category: "Funcional",
    priority: "P3",
    tags: ["BL-558", "valoracion", "privacidad", "teclado"],
  }),
  // BL-592: «Llamar al mozo» en la barra superior del menú.
  128: e2e("comensal", "HU-019", {
    category: "Accesibilidad",
    priority: "P2",
    tags: ["BL-592", "responsive", "llamado-mozo"],
  }),
  129: e2e("comensal", "HU-019", {
    category: "Funcional",
    priority: "P2",
    tags: ["BL-592", "llamado-mozo"],
  }),
};
/**
 * Datos de los contratos PactJS (TC-C). Requirement con la HU que usa el
 * endpoint; Component `api`; el proveedor como tag (`mercadopago`, después
 * `surtec`, BL-216), así se filtra por proveedor en un solo plan.
 */
const contrato = (requirement, proveedor, extra = {}) => ({
  category: "Funcional",
  component: "api",
  requirement,
  ...extra,
  tags: [requirement, "contrato", proveedor, ...(extra.tags ?? [])],
});
const DATOS_CONTRATO = {
  // Mercado Pago, API Orders (BL-215).
  1: contrato("HU-007", "mercadopago", { priority: "P1", tags: ["BL-215"] }),
  2: contrato("HU-007", "mercadopago", { priority: "P1", tags: ["BL-215"] }),
  3: contrato("HU-007", "mercadopago", { priority: "P2", tags: ["BL-215"] }),
  4: contrato("HU-032", "mercadopago", {
    priority: "P1",
    tags: ["BL-215", "BL-78"],
  }),
  5: contrato("HU-032", "mercadopago", {
    priority: "P2",
    tags: ["BL-215", "BL-78"],
  }),
  6: contrato("HU-032", "mercadopago", {
    priority: "P2",
    tags: ["BL-215", "BL-78"],
  }),
  7: contrato("HU-032", "mercadopago", {
    priority: "P2",
    tags: ["BL-215", "BL-78"],
  }),
  // Mercado Pago, notificación de webhook (BL-215).
  8: contrato("HU-032", "mercadopago", {
    priority: "P1",
    tags: ["BL-215", "BL-78", "webhook"],
  }),
  9: contrato("HU-032", "mercadopago", {
    priority: "P1",
    tags: ["BL-215", "BL-78", "webhook"],
  }),
  // Surtec, facturación electrónica: autenticación y e-Ticket (BL-216).
  10: contrato("HU-009", "surtec", { priority: "P1", tags: ["BL-216"] }),
  11: contrato("HU-009", "surtec", { priority: "P2", tags: ["BL-216"] }),
  12: contrato("HU-009", "surtec", { priority: "P1", tags: ["BL-216"] }),
  13: contrato("HU-009", "surtec", { priority: "P2", tags: ["BL-216"] }),
  14: contrato("HU-009", "surtec", { priority: "P2", tags: ["BL-216"] }),
  // Surtec: emisión de e-Factura (BL-453).
  15: contrato("HU-009", "surtec", { priority: "P1", tags: ["BL-453"] }),
  16: contrato("HU-009", "surtec", { priority: "P2", tags: ["BL-453"] }),
  // Surtec: estado de los CFE ante la DGI (BL-455).
  // Estado ante la DGI con la API v2 de Surtec (BL-471): por id y por id_externo.
  17: contrato("HU-009", "surtec", {
    priority: "P1",
    tags: ["BL-455", "BL-471"],
  }),
  18: contrato("HU-009", "surtec", {
    priority: "P2",
    tags: ["BL-455", "BL-471"],
  }),
  // Surtec: emisión con el servicio no disponible (BL-96).
  19: contrato("HU-023", "surtec", { priority: "P1", tags: ["BL-96"] }),
  // Surtec: PDF de un CFE emitido (BL-454).
  20: contrato("HU-009", "surtec", { priority: "P2", tags: ["BL-454"] }),
  // HU-024 (BL-104): nota de crédito en Surtec y reembolso en Mercado Pago.
  21: contrato("HU-024", "surtec", { priority: "P1", tags: ["BL-104"] }),
  22: contrato("HU-024", "mercadopago", { priority: "P1", tags: ["BL-104"] }),
  // HU-011 (BL-488): API de POS (venta, duplicado, no disponible, anulación).
  23: contrato("HU-011", "pos", { priority: "P1", tags: ["BL-488"] }),
  24: contrato("HU-011", "pos", {
    priority: "P1",
    tags: ["BL-488", "idempotencia"],
  }),
  25: contrato("HU-011", "pos", {
    priority: "P2",
    tags: ["BL-488", "resiliencia"],
  }),
  26: contrato("HU-011", "pos", { priority: "P1", tags: ["BL-488"] }),
  // HU-011 (BL-489): ventas hechas en el POS.
  27: contrato("HU-011", "pos", { priority: "P1", tags: ["BL-489"] }),
};
/**
 * BL-607: datos de los casos de performance (TC-P). Todos son Category
 * Performance y P1: verifican un tiempo, un puntaje o FPS de la Línea de
 * Base, con 20 usuarios o 20 mesas.
 */
const casoPerformance = (component, requirement, extra = {}) => ({
  category: "Performance",
  priority: "P1",
  component,
  requirement,
  ...extra,
  tags: [requirement, "performance", ...(extra.tags ?? [])],
});
const DATOS_PERFORMANCE = {
  1: casoPerformance("comensal", "HU-001", {
    tags: ["k6", "BL-492", "BL-607"],
  }),
  2: casoPerformance("pedidos", "HU-003", { tags: ["k6", "BL-492", "BL-607"] }),
  3: casoPerformance("comensal", "HU-001", { tags: ["lighthouse", "BL-437"] }),
  4: casoPerformance("mesas", "HU-016", { tags: ["RD.05", "BL-607"] }),
};
const DATOS = PERFORMANCE
  ? DATOS_PERFORMANCE
  : CONTRATO
    ? DATOS_CONTRATO
    : E2E
      ? DATOS_E2E
      : DATOS_INTEGRACION;

const DATOS_POR_DEFECTO = {
  category: "Funcional",
  priority: "P3",
  component: null,
  requirement: "",
  tags: [],
};

// ── Casos del código ─────────────────────────────────────────────────────────

/** Títulos `[TC-I-NNN] ...` de los it() y test(), con su archivo y línea. */
function casosDelCodigo() {
  // Un literal entre comillas simples, dobles o backticks que empieza con
  // [TC-I-NNN]. Cada alternativa admite las otras comillas adentro (hay
  // títulos con "En preparación").
  const p = TIPO.prefijo;
  const patron = new RegExp(
    `'(\\[${p}-(\\d{3})\\][^'\\n]*)'|"(\\[${p}-(\\d{3})\\][^"\\n]*)"|\`(\\[${p}-(\\d{3})\\][^\`\\n]*)\``,
    "g",
  );
  const casos = new Map();
  const archivos = readdirSync(DIRECTORIO_TESTS, { recursive: true })
    .map((a) => String(a).replaceAll("\\", "/"))
    .filter(TIPO.esSpec)
    .sort();
  for (const archivo of archivos) {
    const fuente = readFileSync(join(DIRECTORIO_TESTS, archivo), "utf8");
    for (const m of fuente.matchAll(patron)) {
      const titulo = m[1] ?? m[3] ?? m[5];
      const numero = Number(m[2] ?? m[4] ?? m[6]);
      const linea = fuente.slice(0, m.index).split("\n").length;
      if (casos.has(numero)) {
        throw new Error(
          `${p}-${String(numero).padStart(3, "0")} está repetido en el código (${casos.get(numero).script} y ${archivo}:${linea})`,
        );
      }
      casos.set(numero, { numero, titulo, script: `${archivo}:${linea}` });
    }
  }
  return [...casos.values()].sort((a, b) => a.numero - b.numero);
}

/**
 * Bloques `## TC-I-NNN` de descripciones-integracion.md: número → texto.
 * Lo que está antes del primer bloque es la explicación del archivo.
 */
function descripcionesDelArchivo() {
  const partes = readFileSync(ARCHIVO_DESCRIPCIONES, "utf8")
    .replaceAll("\r\n", "\n")
    .split(new RegExp(`^## ${TIPO.prefijo}-(\\d{3})[ \\t]*$`, "m"));
  const descripciones = new Map();
  for (let i = 1; i < partes.length; i += 2) {
    descripciones.set(Number(partes[i]), partes[i + 1].trim());
  }
  return descripciones;
}

// ── Kiwi (JSON-RPC) ──────────────────────────────────────────────────────────

function variable(nombre) {
  const valor = process.env[nombre];
  if (!valor) {
    console.error(`Falta la variable de entorno ${nombre}.`);
    process.exit(1);
  }
  return valor;
}

const URL_RPC = `${variable("KIWI_TCMS_URL").replace(/\/+$/, "")}/json-rpc/`;
let sesion = null;
let idPedido = 0;

async function rpc(metodo, parametros = []) {
  const res = await fetch(URL_RPC, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(sesion ? { Cookie: `sessionid=${sesion}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: metodo,
      params: parametros,
      id: ++idPedido,
    }),
  });
  if (!res.ok) {
    throw new Error(`${metodo}: HTTP ${res.status}`);
  }
  const cuerpo = await res.json();
  if (cuerpo.error) {
    throw new Error(
      `${metodo}: ${cuerpo.error.message ?? JSON.stringify(cuerpo.error)}`,
    );
  }
  return cuerpo.result;
}

async function unico(metodo, filtro, descripcion) {
  const encontrados = await rpc(metodo, [filtro]);
  if (encontrados.length !== 1) {
    throw new Error(
      `Se esperaba un solo ${descripcion} y hay ${encontrados.length} (${JSON.stringify(filtro)})`,
    );
  }
  return encontrados[0];
}

const numeroDe = (summary) => {
  const m = new RegExp(`^\\[${TIPO.prefijo}-(\\d{3})\\]`).exec(summary ?? "");
  return m ? Number(m[1]) : null;
};

/**
 * Kiwi devuelve el título con las comillas y los signos < > & escapados
 * (&quot;, &lt;…). Para comparar se usa el texto sin escapar.
 */
const sinEscapar = (texto) =>
  (texto ?? "")
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

/**
 * Títulos que Kiwi guarda escapados: el plugin de JUnit los busca con el
 * texto original, no los encuentra y crea un caso nuevo en cada corrida.
 * En el código se usan «» y palabras («menos de 1 s») en su lugar.
 */
const CARACTERES_ESCAPADOS = /["'<>&]/;

const textoNormalizado = (texto) =>
  sinEscapar(texto).replaceAll("\r\n", "\n").trim();

const sinPrefijo = (titulo) =>
  (titulo ?? "")
    .replace(new RegExp(`^\\[${TIPO.prefijo}-\\d{3}\\]\\s*`), "")
    .trim();

// ── Principal ────────────────────────────────────────────────────────────────

async function main() {
  const casos = casosDelCodigo();
  console.log(
    `Código: ${casos.length} casos ${TIPO.prefijo} en ${DIRECTORIO_TESTS}.`,
  );

  const conEscapados = casos.filter((c) => CARACTERES_ESCAPADOS.test(c.titulo));
  if (conEscapados.length > 0) {
    console.error(
      "\nEstos títulos tienen comillas o < > &. Kiwi los guarda escapados y el plugin de JUnit crearía un caso nuevo en cada corrida. Cambialos en el código (por ejemplo, «» en vez de comillas) y volvé a correr el script:",
    );
    for (const c of conEscapados) console.error(`  ${c.titulo}  [${c.script}]`);
    process.exit(1);
  }

  sesion = await rpc("Auth.login", [
    variable("KIWI_TCMS_USERNAME"),
    variable("KIWI_TCMS_PASSWORD"),
  ]);

  const plan = await unico(
    "TestPlan.filter",
    { name: NOMBRE_PLAN },
    "Test Plan",
  );
  console.log(
    `Kiwi: Test Plan «${NOMBRE_PLAN}» (id ${plan.id}, producto ${plan.product__name}).`,
  );

  const enPlan = await rpc("TestCase.filter", [{ plan: plan.id }]);
  // Se busca por el TC-I del principio del título y, si en Kiwi está sin ese
  // prefijo, por el texto. Así un caso cargado sin «[TC-I-NNN] » aparece
  // como «otro título» (se corrige) y no como faltante (se duplicaría).
  // Puede haber más de un caso con el mismo número: el plugin de JUnit crea
  // uno nuevo cuando no encuentra el título exacto (por ejemplo, después de
  // un cambio de título o de una renumeración). Se agrupan todos.
  const porNumero = new Map();
  const porTexto = new Map();
  for (const caso of enPlan) {
    const numero = numeroDe(caso.summary);
    if (numero === null)
      porTexto.set(sinPrefijo(sinEscapar(caso.summary)), caso);
    else porNumero.set(numero, [...(porNumero.get(numero) ?? []), caso]);
  }

  const iguales = [];
  const titulosDistintos = [];
  const faltantes = [];
  // Casos de Kiwi que sobran: duplicados del mismo test y casos con un
  // número que en el código es de otro test (renumerados).
  const sobrantes = [];
  const elegidos = [];
  for (const caso of casos) {
    const candidatos = porNumero.get(caso.numero) ?? [];
    const porTitulo = porTexto.get(sinPrefijo(caso.titulo));
    if (porTitulo) candidatos.push(porTitulo);
    if (candidatos.length === 0) {
      faltantes.push(caso);
      continue;
    }
    const exactos = candidatos.filter(
      (k) => sinEscapar(k.summary) === caso.titulo,
    );
    // Se queda el de título exacto más completo (el cargado por este script
    // antes que el que creó el plugin solo con el título); a igualdad, el
    // más viejo.
    const elegido = (exactos.length ? exactos : candidatos)
      .slice()
      .sort((a, b) => completitud(b) - completitud(a) || a.id - b.id)[0];
    for (const k of candidatos) {
      if (k !== elegido) sobrantes.push({ caso: k, queda: elegido, del: caso });
    }
    elegidos.push({ caso, enKiwi: elegido });
    if (sinEscapar(elegido.summary) === caso.titulo) iguales.push(caso);
    else titulosDistintos.push({ ...caso, enKiwi: elegido });
  }
  // Números que ya no existen en el código.
  const enCodigo = new Set(casos.map((c) => c.numero));
  for (const [numero, grupo] of porNumero) {
    if (enCodigo.has(numero)) continue;
    for (const k of grupo) sobrantes.push({ caso: k, queda: null, del: null });
  }

  // Campos que faltan en los casos que quedan (los que creó el plugin solo
  // con el título): se completan con DATOS, sin pisar lo que ya tienen.
  const incompletos = elegidos
    .map(({ caso, enKiwi }) => ({
      caso,
      enKiwi,
      cambios: camposQueFaltan(caso, enKiwi),
    }))
    .filter((x) => Object.keys(x.cambios).length > 0);

  console.log(`\nYa están igual: ${iguales.length}.`);

  console.log(`\nCon otro título en Kiwi: ${titulosDistintos.length}.`);
  for (const c of titulosDistintos) {
    console.log(`  TC-${c.enKiwi.id}`);
    console.log(`    Kiwi:   ${c.enKiwi.summary}`);
    console.log(`    Código: ${c.titulo}`);
  }

  console.log(
    `\nSobran en Kiwi (duplicados o renumerados): ${sobrantes.length}.`,
  );
  for (const { caso, queda, del } of sobrantes) {
    const motivo = queda
      ? `queda TC-${queda.id} para ${TIPO.prefijo}-${String(del.numero).padStart(3, "0")}`
      : "el número ya no existe en el código";
    console.log(`  TC-${caso.id} ${caso.summary}  (${motivo})`);
  }

  console.log(`\nCon campos sin completar: ${incompletos.length}.`);
  for (const { enKiwi, cambios } of incompletos) {
    console.log(
      `  TC-${enKiwi.id} ${enKiwi.summary}  (${Object.keys(cambios).join(", ")})`,
    );
  }

  // Casos del código que en Kiwi no están en CONFIRMED (los E2E cargados a
  // mano quedaron en PROPOSED hasta su primera corrida en verde).
  const confirmado = await unico(
    "TestCaseStatus.filter",
    { name: "CONFIRMED" },
    "estado CONFIRMED",
  );
  const sinConfirmar = elegidos
    .map((e) => e.enKiwi)
    .filter((caso) => caso.case_status !== confirmado.id);
  console.log(`\nSin CONFIRMED en Kiwi: ${sinConfirmar.length}.`);
  for (const caso of sinConfirmar) {
    console.log(`  TC-${caso.id} ${caso.summary} (${caso.case_status__name})`);
  }

  console.log(`\nFaltan en Kiwi: ${faltantes.length}.`);
  for (const c of faltantes) {
    const sinDatos = DATOS[c.numero]
      ? ""
      : "  (sin datos en el script: completar a mano)";
    console.log(`  ${c.titulo}  [${c.script}]${sinDatos}`);
  }

  if (!APLICAR) {
    if (DESCRIPCIONES) {
      const aCrear = new Set(faltantes.map((c) => c.numero));
      await sincronizarDescripciones(plan.id, false, aCrear);
    }
    console.log(
      "\nNo se cambió nada. Para cargar, volvé a correrlo con --aplicar.",
    );
    return;
  }

  for (const c of titulosDistintos) {
    await rpc("TestCase.update", [c.enKiwi.id, { summary: c.titulo }]);
    console.log(`Título corregido: TC-${c.enKiwi.id} → ${c.titulo}`);
  }

  for (const caso of sinConfirmar) {
    await rpc("TestCase.update", [caso.id, { case_status: confirmado.id }]);
    console.log(`Confirmado: TC-${caso.id}`);
  }

  if (sobrantes.length > 0) {
    await retirarSobrantes(sobrantes, plan.id);
  }
  if (incompletos.length > 0) {
    await completarCampos(incompletos, plan.product);
  }

  if (faltantes.length > 0) {
    await crearFaltantes(faltantes, plan.id, plan.product);
  }
  if (DESCRIPCIONES) await sincronizarDescripciones(plan.id, true);
}

/**
 * Qué tan completo está un caso de Kiwi: los que creó el plugin de JUnit
 * solo tienen el título (categoría por defecto, sin requirement, script ni
 * descripción).
 */
function completitud(caso) {
  return (
    (caso.category__name && caso.category__name !== "--default--" ? 1 : 0) +
    (caso.requirement ? 1 : 0) +
    (caso.script ? 1 : 0) +
    (textoNormalizado(caso.text) ? 1 : 0)
  );
}

/** Descripción que se carga cuando el caso no tiene ninguna. */
const textoPorDefecto = (script) =>
  [
    "### Precondición",
    "Ver el test automatizado.",
    "",
    "### Pasos",
    `Automatizado en \`${DIRECTORIO_TESTS}/${script}\`.`,
    "",
    "### Resultado esperado",
    "El test pasa.",
  ].join("\n");

/**
 * Campos vacíos de un caso que quedó en Kiwi, con el valor que les
 * corresponde según DATOS. No pisa lo que ya tiene cargado.
 */
function camposQueFaltan(caso, enKiwi) {
  const datos = DATOS[caso.numero];
  const cambios = {};
  if (
    datos &&
    (!enKiwi.category__name || enKiwi.category__name === "--default--")
  )
    cambios.category = datos.category ?? DATOS_POR_DEFECTO.category;
  if (datos?.requirement && !enKiwi.requirement)
    cambios.requirement = datos.requirement;
  if (!enKiwi.script) cambios.script = TIPO.comando(caso.script, caso.titulo);
  if (!enKiwi.is_automated) cambios.is_automated = true;
  if (!textoNormalizado(enKiwi.text))
    cambios.text = textoPorDefecto(caso.script);
  // Tags y componente: solo en los casos que creó el plugin (sin categoría),
  // que no tienen ninguno.
  if (datos && cambios.category) {
    if (datos.tags?.length) cambios.tags = datos.tags;
    if (datos.component) cambios.component = datos.component;
  }
  return cambios;
}

/**
 * Saca del plan los casos que sobran, los pasa a DISABLED y les cambia el
 * título a «[RETIRADO] …». El plugin de JUnit busca por título exacto en
 * todo el producto: con el título original seguiría registrando
 * resultados en el caso equivocado.
 */
async function retirarSobrantes(sobrantes, idPlan) {
  const deshabilitado = await unico(
    "TestCaseStatus.filter",
    { name: "DISABLED" },
    "estado DISABLED",
  );
  for (const { caso, queda } of sobrantes) {
    const titulo = sinEscapar(caso.summary);
    await rpc("TestCase.update", [
      caso.id,
      {
        summary: titulo.startsWith("[RETIRADO]")
          ? titulo
          : `[RETIRADO] ${titulo}`.slice(0, 255),
        case_status: deshabilitado.id,
      },
    ]);
    await rpc("TestPlan.remove_case", [idPlan, caso.id]);
    console.log(
      `Retirado: TC-${caso.id}${queda ? ` (queda TC-${queda.id})` : ""}`,
    );
  }
}

/** Completa los campos vacíos de los casos que quedan. */
async function completarCampos(incompletos, producto) {
  const categorias = new Map();
  for (const { enKiwi, cambios } of incompletos) {
    const { tags, component, category, ...resto } = cambios;
    const actualizacion = { ...resto };
    if (category) {
      if (!categorias.has(category)) {
        const c = await unico(
          "Category.filter",
          { name: category, product: producto },
          `Category ${category}`,
        );
        categorias.set(category, c.id);
      }
      actualizacion.category = categorias.get(category);
    }
    if (Object.keys(actualizacion).length > 0) {
      await rpc("TestCase.update", [enKiwi.id, actualizacion]);
    }
    for (const tag of tags ?? []) {
      await rpc("TestCase.add_tag", [enKiwi.id, tag]);
    }
    if (component) {
      try {
        await rpc("TestCase.add_component", [enKiwi.id, component]);
      } catch (error) {
        console.warn(
          `  Aviso: no se pudo asignar el componente ${component} a TC-${enKiwi.id}: ${error.message}`,
        );
      }
    }
    console.log(
      `Completado: TC-${enKiwi.id} (${Object.keys(cambios).join(", ")})`,
    );
  }
}

/** Crea los casos que faltan y los agrega al plan. */
async function crearFaltantes(faltantes, idPlan, producto) {
  const confirmado = await unico(
    "TestCaseStatus.filter",
    { name: "CONFIRMED" },
    "estado CONFIRMED",
  );
  const categorias = new Map();
  const prioridades = new Map();
  const idCategoria = async (nombre) => {
    if (!categorias.has(nombre)) {
      const c = await unico(
        "Category.filter",
        { name: nombre, product: producto },
        `Category ${nombre}`,
      );
      categorias.set(nombre, c.id);
    }
    return categorias.get(nombre);
  };
  const idPrioridad = async (valor) => {
    if (!prioridades.has(valor)) {
      const p = await unico(
        "Priority.filter",
        { value: valor },
        `Priority ${valor}`,
      );
      prioridades.set(valor, p.id);
    }
    return prioridades.get(valor);
  };

  for (const c of faltantes) {
    const datos = DATOS[c.numero] ?? DATOS_POR_DEFECTO;
    const creado = await rpc("TestCase.create", [
      {
        summary: c.titulo,
        category: await idCategoria(datos.category),
        priority: await idPrioridad(datos.priority),
        case_status: confirmado.id,
        is_automated: true,
        script: TIPO.comando(c.script, c.titulo),
        requirement: datos.requirement,
        text: textoPorDefecto(c.script),
      },
    ]);
    await rpc("TestPlan.add_case", [idPlan, creado.id]);
    for (const tag of datos.tags) {
      await rpc("TestCase.add_tag", [creado.id, tag]);
    }
    if (datos.component) {
      try {
        await rpc("TestCase.add_component", [creado.id, datos.component]);
      } catch (error) {
        console.warn(
          `  Aviso: no se pudo asignar el componente ${datos.component} a TC-${creado.id}: ${error.message}`,
        );
      }
    }
    console.log(`Creado: TC-${creado.id} ${c.titulo}`);
  }
}

/**
 * Compara la descripción de los casos del plan con descripciones-integracion.md
 * y, si aplicar es true, reemplaza las que cambiaron.
 */
async function sincronizarDescripciones(idPlan, aplicar, aCrear = new Set()) {
  const descripciones = descripcionesDelArchivo();
  const enPlan = await rpc("TestCase.filter", [{ plan: idPlan }]);
  const porNumero = new Map();
  for (const caso of enPlan) {
    const numero = numeroDe(caso.summary);
    if (numero !== null) porNumero.set(numero, caso);
  }

  const cambian = [];
  const sinCaso = [];
  let conCasoNuevo = 0;
  for (const [numero, texto] of descripciones) {
    const caso = porNumero.get(numero);
    if (!caso && aCrear.has(numero)) conCasoNuevo++;
    else if (!caso) sinCaso.push(numero);
    else if (textoNormalizado(caso.text) !== texto)
      cambian.push({ caso, texto });
  }

  console.log(
    `\nDescripciones: ${descripciones.size} en el archivo, ${cambian.length} para actualizar.`,
  );
  if (conCasoNuevo > 0) {
    console.log(
      `  Más ${conCasoNuevo} de casos que faltan: se cargan después de crearlos, en la misma corrida con --aplicar.`,
    );
  }
  for (const { caso } of cambian)
    console.log(`  TC-${caso.id} ${caso.summary}`);
  for (const numero of sinCaso) {
    console.warn(
      `  Aviso: ${TIPO.prefijo}-${String(numero).padStart(3, "0")} tiene descripción en el archivo pero no está en el plan.`,
    );
  }
  if (!aplicar) return;

  for (const { caso, texto } of cambian) {
    await rpc("TestCase.update", [caso.id, { text: texto }]);
    console.log(`Descripción actualizada: TC-${caso.id}`);
  }
}

main().catch((error) => {
  console.error(`\nError: ${error.message}`);
  process.exit(1);
});
