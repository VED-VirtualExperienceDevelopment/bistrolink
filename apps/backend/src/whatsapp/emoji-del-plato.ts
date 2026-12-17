/**
 * El emoji que acompaña a cada plato en la carta del bot de WhatsApp
 * (BL-631). Se elige por las palabras del nombre del plato y, si no hay
 * ninguna conocida, por las de su categoría. Si tampoco, el plato va sin
 * emoji: es preferible a uno genérico que no dice nada.
 *
 * Las palabras se comparan normalizadas (minúsculas, sin tildes, «ñ» como
 * «n») y enteras, con plural en «s» o «es»: «Ñoquis» → «noqui», «Ravioles»
 * → «raviol». Gana la palabra que aparece primero en el nombre, porque en
 * español el plato suele ir adelante («Hamburguesa con papas fritas» →
 * 🍔); si dos empiezan en la misma palabra, gana la más larga («Ensalada de
 * frutas» → 🍓, no 🥗).
 */
const EMOJIS: ReadonlyArray<readonly [string, readonly string[]]> = [
  // Comidas
  ['🍕', ['pizza', 'pizzeta', 'muzza', 'muzzarella', 'fugazza', 'fugazzeta']],
  ['🍔', ['hamburguesa', 'burger']],
  [
    '🥪',
    ['chivito', 'sandwich', 'sandwiche', 'sanguche', 'refuerzo', 'tostado'],
  ],
  ['🌭', ['pancho', 'hot dog', 'frankfurter']],
  ['🥟', ['empanada']],
  ['🥗', ['ensalada']],
  ['🍟', ['papas fritas', 'fritas']],
  ['🥔', ['papa', 'pure']],
  [
    '🍝',
    [
      'pasta',
      'fideo',
      'tallarin',
      'noqui',
      'raviol',
      'ravioli',
      'sorrentino',
      'lasana',
      'lasagna',
      'canelon',
      'capeletti',
    ],
  ],
  ['🍗', ['pollo', 'pechuga', 'suprema', 'alita']],
  [
    '🥩',
    [
      'milanesa',
      'carne',
      'asado',
      'bife',
      'entrecot',
      'vacio',
      'churrasco',
      'lomo',
      'parrilla',
      'parrillada',
    ],
  ],
  ['🐟', ['pescado', 'merluza', 'salmon', 'atun', 'brotola', 'corvina']],
  ['🦐', ['camaron', 'langostino', 'marisco']],
  ['🍣', ['sushi', 'nigiri', 'sashimi']],
  ['🌮', ['taco', 'burrito', 'fajita']],
  ['🍲', ['guiso', 'estofado', 'puchero', 'buseca', 'sopa', 'lenteja']],
  ['🥘', ['paella']],
  ['🍚', ['arroz', 'risotto']],
  ['🥚', ['huevo', 'tortilla']],
  ['🧀', ['queso']],
  ['🍞', ['pan']],
  // Postres y panadería
  ['🍓', ['ensalada de frutas', 'fruta', 'frutilla']],
  ['🍰', ['postre', 'torta', 'pastel', 'cheesecake']],
  ['🥧', ['pie']],
  ['🍮', ['flan', 'budin']],
  ['🍨', ['helado']],
  ['🍫', ['chocolate', 'brownie']],
  ['🥐', ['medialuna', 'croissant', 'bizcocho']],
  ['🥞', ['panqueque', 'crepe']],
  // Bebidas
  [
    '☕',
    [
      'cafe',
      'cafeteria',
      'cortado',
      'capuchino',
      'cappuccino',
      'expreso',
      'espresso',
    ],
  ],
  ['🧉', ['mate']],
  ['🍵', ['te', 'infusion']],
  ['💧', ['agua']],
  ['🧃', ['jugo', 'exprimido']],
  [
    '🥤',
    [
      'bebida',
      'refresco',
      'gaseosa',
      'coca',
      'cola',
      'soda',
      'licuado',
      'batido',
    ],
  ],
  ['🍺', ['cerveza', 'birra', 'chopp']],
  ['🍷', ['vino', 'tannat', 'malbec', 'merlot', 'cabernet']],
  ['🥂', ['espumante', 'champagne', 'sidra']],
  [
    '🍹',
    ['trago', 'coctel', 'cocktail', 'mojito', 'caipirinha', 'gin', 'fernet'],
  ],
];

/** Cada clave con sus palabras ya separadas, para no partirlas en cada plato. */
const CLAVES = EMOJIS.flatMap(([emoji, claves]) =>
  claves.map((clave) => ({ emoji, palabras: clave.split(' ') })),
);

/** «Ñoquis a la Crema» → ['noquis', 'a', 'la', 'crema']. */
function palabrasDe(texto: string): string[] {
  return texto
    .normalize('NFD')
    .replaceAll(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((palabra) => palabra !== '');
}

/** «noquis» es «noqui»; «ravioles», «raviol». */
function esLaPalabra(palabra: string, clave: string): boolean {
  return (
    palabra === clave || palabra === `${clave}s` || palabra === `${clave}es`
  );
}

function empiezaAca(
  palabras: string[],
  desde: number,
  clave: string[],
): boolean {
  return clave.every((parte, i) =>
    esLaPalabra(palabras[desde + i] ?? '', parte),
  );
}

function emojiDelTexto(texto: string): string | null {
  const palabras = palabrasDe(texto);
  for (let desde = 0; desde < palabras.length; desde += 1) {
    let elegido: { emoji: string; largo: number } | null = null;
    for (const { emoji, palabras: clave } of CLAVES) {
      if (
        clave.length > (elegido?.largo ?? 0) &&
        empiezaAca(palabras, desde, clave)
      ) {
        elegido = { emoji, largo: clave.length };
      }
    }
    if (elegido) return elegido.emoji;
  }
  return null;
}

/** El emoji del plato por su nombre; si no, por su categoría; si no, null. */
export function emojiDelPlato(
  nombre: string,
  categoria: string,
): string | null {
  return emojiDelTexto(nombre) ?? emojiDelTexto(categoria);
}
