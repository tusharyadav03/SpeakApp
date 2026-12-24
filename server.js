require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const dgram = require('dgram');

// ─── Config ──────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3001;
const JWT_SECRET = process.env.JWT_SECRET || '292dbe5a65bfc136b1304ade415f8e79034e8a0872bc4f32c0fa0547564147b1bc90993151359a236d16d8bf2cd3d7a1ae8965ac0d49a41386811c91321bebbb';
if (!process.env.JWT_SECRET) console.warn('⚠️  JWT_SECRET not set in env — using built-in fallback. Set JWT_SECRET in production!');
// Try 'dist_out' first (new), then 'dist' (legacy) for backwards compat
const CLIENT_DIST = process.env.CLIENT_DIST
  ? path.resolve(process.env.CLIENT_DIST)
  : fs.existsSync(path.join(__dirname, 'client', 'dist_out'))
    ? path.join(__dirname, 'client', 'dist_out')
    : path.join(__dirname, 'client', 'dist');

// ─── Where guests reach this server ──────────────────────────────────────────
// Phones only allow the microphone on https pages. A hosted deployment (Render
// etc.) already has https. When running on a laptop we also open a second,
// self-signed https port so phones on the same Wi-Fi can use their mic.
const IS_HOSTED = !!(process.env.RENDER || process.env.DYNO || process.env.NODE_ENV === 'production');
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
const HTTPS_PORT = (() => {
  const n = Number(process.env.HTTPS_PORT);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 3443;
})();
const WANT_LOCAL_HTTPS = !IS_HOSTED && process.env.LOCAL_HTTPS !== '0';
let localHttpsReady = false;

function lanIPs() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal && !ni.address.startsWith('169.254.')) out.push(ni.address);
    }
  }
  return out;
}

// The address phones on the same Wi-Fi should use. A laptop can have several
// (VPN, virtual machines, Ethernet + Wi-Fi); the one the default route uses is
// the best guess, found by "connecting" a UDP socket (no packet is sent).
let primaryIP = null;
function detectPrimaryIP() {
  return new Promise((resolve) => {
    let sock;
    const done = (ip) => {
      try { sock && sock.close(); } catch { /* already closed */ }
      if (ip && lanIPs().includes(ip)) primaryIP = ip;
      resolve(primaryIP);
    };
    try {
      sock = dgram.createSocket('udp4');
      sock.on('error', () => done(null));
      sock.connect(53, '1.1.1.1', () => {
        let ip = null;
        try { ip = sock.address().address; } catch { /* no route */ }
        done(ip);
      });
    } catch { done(null); }
  });
}
function lanIP() {
  const ips = lanIPs();
  return primaryIP && ips.includes(primaryIP) ? primaryIP : ips[0];
}

// Create (or reuse) a self-signed certificate for the local https port.
// Uses the openssl command that ships with macOS/Linux; returns null if absent.
function loadLocalCert() {
  const dir = path.join(__dirname, '.certs');
  const keyFile = path.join(dir, 'local-key.pem');
  const certFile = path.join(dir, 'local-cert.pem');
  const metaFile = path.join(dir, 'hosts.json');
  const CERT_FORMAT = 2; // bump to force a new certificate
  const ips = lanIPs();
  // Reuse only a certificate that is the current format, covers today's
  // addresses, has not expired and really belongs to the stored key.
  try {
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (meta && meta.v === CERT_FORMAT && Array.isArray(meta.ips) && ips.every(ip => meta.ips.includes(ip))) {
      const key = fs.readFileSync(keyFile);
      const cert = fs.readFileSync(certFile);
      const x = new crypto.X509Certificate(cert);
      const daysLeft = (new Date(x.validTo).getTime() - Date.now()) / 86400000;
      if (daysLeft > 7 && x.checkPrivateKey(crypto.createPrivateKey(key))) return { key, cert };
    }
  } catch { /* no usable cert yet */ }
  try {
    fs.mkdirSync(dir, { recursive: true });
    const san = ['DNS:localhost', 'IP:127.0.0.1', ...ips.map(ip => `IP:${ip}`)].join(',');
    const base = ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '365',
      '-keyout', keyFile, '-out', certFile, '-subj', '/CN=SpeakApp Local'];
    const attempts = [
      // What phone browsers expect of a web-server certificate
      [...base, '-addext', `subjectAltName=${san}`, '-addext', 'extendedKeyUsage=serverAuth',
        '-addext', 'keyUsage=digitalSignature,keyEncipherment'],
      [...base, '-addext', `subjectAltName=${san}`],
      base, // very old openssl: no -addext
    ];
    let made = false;
    for (const args of attempts) {
      try { execFileSync('openssl', args, { stdio: 'ignore' }); made = true; break; } catch { /* try the next form */ }
    }
    if (!made) throw new Error('openssl could not create a certificate');
    fs.writeFileSync(metaFile, JSON.stringify({ v: CERT_FORMAT, ips }));
    return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
  } catch (e) {
    console.warn('⚠️  Could not create a local https certificate (is openssl installed?):', e.message);
    return null;
  }
}
const ROOM_STALE_MS = 2 * 60 * 60 * 1000; // 2h — auto-cleanup stale rooms

// ─── Database (in-memory) ────────────────────────────────────────────────────
const users = new Map();
let userIdCounter = 0; // monotonic ID — never reuse
const events = [];
const rooms = new Map();
// socketId → { roomId, role, userId (for attendees) } — fast lookup on disconnect/reconnect
const socketMeta = new Map();

// ─── Profanity Filter (comprehensive multi-language) ────────────────────────
// Uses naughty-words package (28 languages, 2400+ words) + manual additions
const naughtyWords = require('naughty-words');
const PROFANITY = new Set();

// Load all languages from naughty-words package
// word → the languages whose list it is on. A caption whose language is known
// is only checked against that language's words (plus English and the manual
// list), so an innocent word is not starred out because it is rude in another
// language.
const WORD_LANGS = new Map();
Object.entries(naughtyWords).forEach(([code, list]) => {
  if (!Array.isArray(list)) return;
  const lang = code.split('-')[0];
  list.forEach(w => {
    if (!w || w.length < 2) return;
    const word = w.toLowerCase().trim();
    PROFANITY.add(word);
    if (!WORD_LANGS.has(word)) WORD_LANGS.set(word, new Set());
    WORD_LANGS.get(word).add(lang);
  });
});

// Add European languages missing from the package + English derivatives
const extraWords = [
  // English derivatives the package misses
  'fucker', 'fuckers', 'fucked', 'fucks', 'fuking', 'fking', 'fck', 'fuk', 'stfu', 'gtfo', 'lmfao',
  'shithead', 'shitface', 'shithole', 'shitstain', 'bullshitter', 'dipshit', 'horseshit', 'apeshit',
  'asshat', 'asswipe', 'buttfuck', 'clusterfuck', 'mindfuck', 'skullfuck',
  'cocksucker', 'dickhead', 'dickwad', 'douchebag', 'douche',
  'boner', 'blowjob', 'handjob', 'rimjob', 'circlejerk',
  'whoring', 'slutty', 'slutbag',
  'bitchy', 'bitches', 'bitching', 'sonofabitch',
  'nigga', 'niggas', 'nigg3r', 'n1gger', 'n1gga',
  'retard', 'retarded',

  // ═══ Romanian (ro) - COMPREHENSIVE ═══
  'pula', 'pulă', 'pizda', 'pizdă', 'fut', 'futut', 'futu-ți', 'fututi', 'futai', 'muie', 'muist',
  'căcat', 'cacat', 'rahat', 'cur', 'curva', 'curvă', 'curvistina', 'coaie', 'coaiele',
  'bulangiu', 'labagiu', 'sugipula', 'dracului', 'drace', 'prostituată', 'prostituata',
  'nenorocit', 'nenorocită', 'nenorocita', 'poponar', 'bou', 'idiot', 'imbecil', 'cretin',
  'tarfa', 'tâmpit', 'tampit', 'fraier', 'pizdulice', 'pularau', 'mamă-ta', 'mama-ta',
  'morții tăi', 'mortii tai', 'morții mă-tii', 'suge-o', 'sugeo', 'du-te dracu',
  'pizda mă-tii', 'bagă-mi-aș', 'bagamias', 'futu-ți morții', 'căcăcios', 'cacacios',
  'pizdos', 'pulangiu', 'scârbos', 'scarbos', 'împuțit', 'imputit', 'gunoi',
  'jigodie', 'javră', 'javra', 'lichea', 'mizerabil', 'nenoroc', 'laba', 'labă',

  // ═══ Greek (el) - COMPREHENSIVE ═══
  'γαμώ', 'γαμω', 'γαμήσου', 'γαμησου', 'γαμημένε', 'γαμημενε', 'γαμημένο', 'γαμημενο',
  'μαλάκα', 'μαλακα', 'μαλάκας', 'μαλακας', 'μαλακία', 'μαλακια', 'μαλακισμένος', 'μαλακισμενος',
  'πούτσα', 'πουτσα', 'πούτσο', 'πουτσο', 'πουτάνα', 'πουτανα', 'πουτανιό', 'πουτανιο',
  'σκατά', 'σκατα', 'σκατό', 'σκατο', 'σκατοφάτσα', 'σκατοφατσα', 'σκατόψυχος', 'σκατοψυχος',
  'αρχίδι', 'αρχιδι', 'αρχίδια', 'αρχιδια', 'αρχιδάτος', 'αρχιδατος',
  'μουνί', 'μουνι', 'μουνιά', 'μουνια', 'μουνόπανο', 'μουνοπανο',
  'καριόλα', 'καριολα', 'καριόλης', 'καριολης', 'καθίκι', 'καθικι',
  'βρωμιάρα', 'βρωμιαρα', 'βρωμιάρης', 'βρωμιαρης', 'πούστη', 'πουστη',
  'πούστης', 'πουστης', 'κωλοτρυπίδα', 'κωλοτρυπιδα', 'κωλοβάρα', 'κωλοβαρα',
  'κωλαράκος', 'κωλαρακος', 'πιπόνι', 'πιπονι', 'πιπίνι', 'πιπινι',
  'βύζια', 'βυζια', 'βυζάρα', 'βυζαρα', 'πρωκτός', 'πρωκτος',
  'gamo', 'malaka', 'poutana', 'skata', 'arhidi', 'mouni', 'kariola', 'pousti',
  'gamiso', 'gamimene', 'mounopano', 'skatomouni', 'gamisou',

  // ═══ Bulgarian (bg) - COMPREHENSIVE ═══
  'еба', 'ебал', 'ебаще', 'ебати', 'ебаняк', 'ебах', 'ебеш',
  'путка', 'путки', 'курва', 'курви', 'шибан', 'шибана', 'шибано', 'шибаняк',
  'мамка', 'мамкаму', 'мамкати', 'майната', 'майнатати',
  'педал', 'педали', 'педераст', 'педерас', 'гъз', 'газ',
  'лайно', 'лайна', 'лайнар', 'лайняк', 'дупе', 'дупка', 'дупета',
  'копеле', 'копелдак', 'простак', 'простачка', 'глупак', 'идиот',
  'пикая', 'пикаеш', 'пикня', 'лайнарка', 'куче', 'кучка',
  'мърша', 'мръсница', 'мършав', 'мазник', 'мазна',
  'боклук', 'боклуци', 'смрад', 'смрадлив', 'смрадливец',

  // ═══ Croatian / Serbian / Bosnian (hr) - COMPREHENSIVE ═══
  'jebem', 'jebati', 'jebiga', 'jebote', 'jebanje', 'jebo', 'jebala', 'jebač', 'jebac',
  'kurac', 'kurčina', 'kurcina', 'kurceva', 'pička', 'picka', 'pičkica', 'pickica',
  'sranje', 'srat', 'sranje', 'srao', 'usrao', 'posrao', 'usrana',
  'kurva', 'kurve', 'kurvanje', 'kurvetina', 'govno', 'govnar', 'govnarija', 'govnara',
  'drolja', 'šljiva', 'sljiva', 'šupak', 'supak', 'šupčina', 'supcina',
  'seljačino', 'seljacino', 'kreten', 'kretenu', 'idiot', 'budala', 'budalo',
  'mamicu ti', 'majku ti', 'jebem ti majku', 'jebem ti mater',
  'pizda', 'pizdek', 'pizdun', 'pizdunjara',
  'fukara', 'šonja', 'sonja', 'debil', 'debilu', 'glupan', 'glupane',
  'konjino', 'konju', 'magarac', 'magarče', 'smeće', 'smece',

  // ═══ Slovak (sk) - COMPREHENSIVE ═══
  'kurva', 'kurvy', 'kurvin', 'jebať', 'jebat', 'jebem', 'jebnutý', 'jebnuty',
  'piča', 'pica', 'pičoviny', 'picoviny', 'kokot', 'kokotina', 'kokoti',
  'čurák', 'curak', 'čurina', 'curina', 'hovno', 'hovná', 'hovna', 'hovnivál', 'hovnival',
  'sráč', 'srac', 'srať', 'srat', 'zasraný', 'zasrany', 'posrať', 'posrat',
  'debil', 'debilný', 'debilny', 'kretén', 'kreten', 'idiot', 'blbec', 'blb',
  'hajzel', 'hajzlík', 'hajzlik', 'dement', 'dementi',
  'mrdať', 'mrdat', 'mrdka', 'zmrd', 'zmrdi', 'zmrdovi',
  'šľapka', 'slapka', 'štetka', 'stetka', 'kurvik', 'pobehlica',
  'prasa', 'prašivý', 'prasivy', 'hovädina', 'hovadina',

  // ═══ Slovenian (sl) - COMPREHENSIVE ═══
  'kurba', 'kurbe', 'kurac', 'kurec', 'jebati', 'jebem', 'jebiga',
  'pizda', 'pizdek', 'pizdun', 'sranje', 'srat', 'usrat', 'zasran',
  'drek', 'dreka', 'drekov', 'fukati', 'fuka', 'pofukana', 'pofukan',
  'zajebi', 'zajebavat', 'zajebancija', 'mater', 'v materino', 'mamina',
  'prasica', 'prasec', 'svinja', 'kreten', 'idiot', 'debil',
  'peder', 'pedercek', 'kurvin', 'kurbin', 'skurjen',
  'govnar', 'govno', 'dristati', 'dristje', 'smrad', 'smrdljiv',
  'tepec', 'bedak', 'bedakov', 'butec', 'butelj',

  // ═══ Estonian (et) - COMPREHENSIVE ═══
  'kurat', 'krt', 'kuradi', 'kuradima', 'kuratlik',
  'türa', 'tura', 'türapea', 'turapea', 'türanahk', 'turanahk',
  'perse', 'perses', 'persse', 'persevest', 'perseauk',
  'munn', 'munni', 'munnike', 'keps', 'kepsti', 'kepime',
  'jobu', 'jobukas', 'nussima', 'nussida', 'nussi',
  'lits', 'litsi', 'litslik', 'hoor', 'hooratama',
  'sitt', 'sitta', 'sittunud', 'pask', 'paska', 'paskane',
  'raisk', 'raisapea', 'kuu', 'kuuse', 'loll', 'lollike',
  'tölp', 'tolp', 'idioot', 'debiilik', 'debiil',
  'nõme', 'nome', 'tibla', 'kretiin', 'kretiinlik',

  // ═══ Latvian (lv) - COMPREHENSIVE ═══
  'dirsā', 'dirsa', 'dirsai', 'dirsēt', 'dirset', 'dirsāt', 'dirsat',
  'pīzda', 'pizda', 'pīzdec', 'pizdec', 'pīzdīt', 'pizdit', 'pīzdiens', 'pizdiens',
  'sūdā', 'suda', 'sūds', 'suds', 'sasūdīt', 'sasudit',
  'kuce', 'kuces', 'kucēns', 'kucens', 'kuča', 'kuca',
  'pidars', 'pidari', 'pidarasts', 'pidarast', 'pidarass',
  'mauka', 'maukas', 'mauka', 'maukošana', 'maukosana',
  'dirst', 'dirsties', 'piedirst', 'piedirsi',
  'draņķis', 'drankis', 'draņķīgs', 'drankigs',
  'muļķis', 'mulkis', 'debīls', 'debils', 'idiots',
  'pakaļa', 'pakala', 'pakaļā', 'pakala',
  'pists', 'pistā', 'pista', 'pisties', 'izpist',

  // ═══ Lithuanian (lt) - COMPREHENSIVE ═══
  'šūdas', 'sudas', 'šūdo', 'sudo', 'šūdžius', 'sudzius', 'šūdinus', 'sudinus',
  'bybys', 'bybio', 'bybi', 'bybipalaikis',
  'kalė', 'kale', 'kalės', 'kales', 'kalyt', 'kalyte',
  'pyzda', 'pyzdos', 'pyzdec', 'pyzdalūpis', 'pyzdalupis',
  'rupūžė', 'rupuze', 'rupūžės', 'rupuzes',
  'subinė', 'subine', 'subines', 'subinės', 'subinėn', 'subinen',
  'pist', 'pisti', 'nupist', 'nupisti', 'papist', 'papisti',
  'nusimaut', 'mautyti', 'maut', 'nusimautyti',
  'krūtys', 'krutys', 'krūtines', 'krutines',
  'debil', 'debile', 'debilu', 'debilai',
  'kekšė', 'kekse', 'paleistuvė', 'paleistuve', 'paleistuvis',
  'šikna', 'sikna', 'šiknas', 'siknas', 'šiknasparys', 'siknasparys',
  'blet', 'blemba', 'blyn',

  // ═══ Ukrainian (uk) - COMPREHENSIVE ═══
  'блядь', 'бляді', 'блядськи', 'бляха', 'бляхамуха',
  'хуй', 'хуя', 'хує', 'хуєсос', 'хуїв', 'хуйня', 'хуйло',
  'курва', 'курви', 'курвин', 'курвисько',
  'сука', 'суки', 'сучка', 'сучий', 'сучара',
  'залупа', 'залупний', 'залупитись',
  'дрочити', 'дрочила', 'дрочун',
  'їбати', 'їбаний', 'їбанько', 'їбать', 'їбальник',
  'пизда', 'піздюк', 'піздец', 'піздити', 'піздюлі',
  'мудак', 'мудила', 'мудозвін', 'мудозвон',
  'сраний', 'сранка', 'сратися', 'засранець', 'засранка',
  'лайно', 'гівно', 'гівнюк', 'гівняк',
  'дупа', 'жопа', 'жопний', 'жопастий',
  'підар', 'підарас', 'підарасина',
  'падлюка', 'потвора', 'виродок', 'покидьок',

  // ═══ Luxembourgish (lb) - COMPREHENSIVE ═══
  'schäissdrek', 'schäiss', 'scheiss', 'dreck', 'drecksau', 'dreckig',
  'leck', 'leck mech', 'lecken', 'houermamm', 'houer', 'houerkand',
  'arschlach', 'arschloch', 'aaschlach', 'vollidiott', 'idiot',
  'fotze', 'fotz', 'kackbratze', 'kack', 'kacken',
  'wichser', 'wichsen', 'hurensohn', 'huresohn',
  'fick', 'ficken', 'gefickt', 'fickdech', 'fickdechen',
  'schwéng', 'schwanz', 'piss', 'pissen', 'angepisst',
  'depp', 'dummkapp', 'neisel', 'schnull', 'schnëssen',
  'mëscht', 'mischt', 'stronz', 'kutz', 'kutzig',

  // ═══ Missing words from package verification ═══
  // Spanish
  'joder', 'jodido', 'jodidos', 'jódete', 'jodete', 'coger', 'chingada', 'chingado', 'verga', 'vergón', 'vergon',
  // Dutch
  'kanker', 'kankeren', 'kankerlijer', 'tyfuslijer', 'teringlijer', 'pokkelijer',
  // Swedish
  'jävla', 'jävlar', 'jävel', 'skit', 'skita', 'skitsnack', 'hora', 'horor', 'horunge', 'kuksugare', 'fittkärring',
  // Danish
  'fanden', 'for fanden', 'pisse', 'luder', 'røvhul', 'kraftidiot',
  // Finnish
  'saatana', 'saatanan', 'jumalauta', 'helvetti', 'paskahousu', 'mulkku', 'pillu', 'huora',
  // Czech
  'píča', 'pičus', 'zmrd', 'vole', 'hajzl', 'kurváhoř', 'zkurvenej', 'zasranej',
  // Hungarian
  'baszd', 'baszni', 'baszás', 'baszmeg', 'baszódj', 'bazdmeg', 'gecis', 'szaros', 'fasszopó',
  // Turkish
  'amına', 'amina', 'amk', 'amcık', 'amcik', 'yarrak', 'yarrağ', 'yarram', 'yarramı', 'orosbuçocuğu', 'ibne', 'götveren',
  // French additional
  'putain de mère', 'fils de pute', 'va te faire foutre', 'nique ta mère', 'ta gueule',
  // German additional  
  'scheiß', 'scheiss', 'verdammt', 'verfickt', 'wichse', 'schwuchtel', 'missgeburt',
].map(w => w.toLowerCase().trim());

extraWords.forEach(w => { if (w.length >= 2) { PROFANITY.add(w); WORD_LANGS.delete(w); } });

console.log(`🚫 Profanity filter loaded: ${PROFANITY.size} words across 40+ languages`);

// Common compound patterns: "[word] fucker", "[word] shit", etc.
const PROFANITY_SUFFIXES = ['fucker', 'fucking', 'shit', 'shitting', 'ass', 'hole', 'sucker', 'head', 'face', 'bag', 'wipe', 'tard'];
const PROFANITY_PREFIXES = ['mother', 'sister', 'brother', 'father', 'bull', 'horse', 'dumb', 'jack', 'smart', 'dog', 'rat', 'butt', 'shit', 'ass', 'cock'];

// Safe words that should NEVER be filtered (common false positives)
const SAFELIST = new Set([
  // Common short English words (false positives from multilingual profanity lists)
  'am', 'an', 'con', 'fan', 'pot', 'dam',
  'ashley', 'ass', 'assume', 'assault', 'assemble', 'assembly', 'assert', 'assertion', 'assess', 'assessment',
  'asset', 'assets', 'assign', 'assignment', 'assist', 'assistant', 'associate', 'association',
  'class', 'classic', 'classical', 'classification', 'classified', 'classify', 'classroom',
  'brass', 'grass', 'glass', 'mass', 'massive', 'pass', 'passage', 'passenger', 'passing', 'passion', 'passionate',
  'compass', 'embarrass', 'embassy', 'harass', 'harassment',
  'bass', 'bassoon', 'ambassador',
  'cocktail', 'cockpit', 'cockatoo', 'peacock', 'hancock', 'woodcock',
  'scunthorpe', 'sussex', 'essex', 'middlesex',
  'therapist', 'analyst', 'organism', 'title', 'button', 'document',
  'dick', 'dickens', 'dickson', 'dictionary',
  'beaver', 'dam', 'hell', 'hello', 'damn', 'dammit',
  'piss', 'pistol', 'piston', 'piste',
  'shitake', 'shiitake',
  'condom', 'condolence', 'condition', 'conduct', 'conference', 'confide', 'confident',
  'country', 'count', 'counter', 'counsel', 'county',
  'custom', 'customer', 'custody',
  'execute', 'execution', 'executive',
  'homosexual', 'bisexual', 'sexual', 'sexuality',
  'analysis', 'analyst', 'analyze',
  'angina', 'regina', 'vagina',
  'arsenal', 'semen', 'semester', 'seminar', 'penthouse', 'penalty', 'penetrate',
  'cumulative', 'accumulate', 'cucumber', 'document', 'circumstance',
  'happiness', 'happiest', 'therapist',
  'bigger', 'digger', 'trigger', 'snigger', // keep the safe compound-suffix versions
  'putter', 'butter', 'gutter', 'cutter', 'mutter', 'nutter', 'stutter', 'sputter', 'clutter', 'flutter', 'shutter', 'utter',
  'hooker', // surname
  'con', 'concern', 'concept', 'conclude', 'conclusion', 'concrete', 'consent', 'consider', 'consist', 'constant',
  'fan', 'fancy', 'fantastic', 'fantasy', 'fandom',
  'sex', 'sexist', 'sexism',
  'hoe', 'hoer', 'shoe', 'shoer',
  'tit', 'title', 'titan', 'titanium',
  'pik', 'pike', 'spike',
  'kuk', 'kuku', 'kukui',
  'lul', 'lull', 'lullaby',
]);

function filterProfanity(text, lang) {
  let beeped = false;
  const base = typeof lang === 'string' ? lang.split('-')[0] : '';
  // With a known language, skip words that are only rude in some other one.
  const isBad = (w) => {
    if (!PROFANITY.has(w)) return false;
    const langs = base && WORD_LANGS.get(w);
    return !langs || langs.has(base) || langs.has('en');
  };

  // STEP 1: Check multi-word phrases first (e.g. "hijo de puta", "son of a bitch")
  let result = text;
  const lowerFull = text.toLowerCase();
  for (const phrase of PROFANITY) {
    if (phrase.includes(' ') && lowerFull.includes(phrase) && isBad(phrase)) {
      beeped = true;
      const regex = new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
      result = result.replace(regex, (m) => m[0] + '*'.repeat(m.length - 1));
    }
  }

  // STEP 2: Check individual words
  const tokens = result.split(/(\s+)/);
  const filtered = tokens.map(word => {
    if (!word.trim()) return word; // whitespace

    const clean = word.toLowerCase().replace(/[.,!?;:'"()\-_!@#$%^&*]/g, '');
    if (clean.length < 2) return word;

    // Skip safe words
    if (SAFELIST.has(clean)) return word;

    // Exact match
    if (isBad(clean)) {
      beeped = true;
      const punct = word.match(/[.,!?;:'"()\-_!@#$%^&*]+$/)?.[0] || '';
      const core = word.slice(0, word.length - punct.length);
      return core[0] + '*'.repeat(Math.max(core.length - 1, 1)) + punct;
    }

    // Compound check: "motherfucker", "sisterfucker", "bullshit" etc.
    const lower = clean;
    for (const suffix of PROFANITY_SUFFIXES) {
      if (lower.endsWith(suffix) && lower.length > suffix.length) {
        const prefix = lower.slice(0, lower.length - suffix.length);
        if (PROFANITY_PREFIXES.includes(prefix) || isBad(prefix)) {
          beeped = true;
          const punct = word.match(/[.,!?;:'"()\-_!@#$%^&*]+$/)?.[0] || '';
          const core = word.slice(0, word.length - punct.length);
          return core[0] + '*'.repeat(Math.max(core.length - 1, 1)) + punct;
        }
      }
    }
    for (const prefix of PROFANITY_PREFIXES) {
      if (lower.startsWith(prefix) && isBad(lower.slice(prefix.length))) {
        beeped = true;
        const punct = word.match(/[.,!?;:'"()\-_!@#$%^&*]+$/)?.[0] || '';
        const core = word.slice(0, word.length - punct.length);
        return core[0] + '*'.repeat(Math.max(core.length - 1, 1)) + punct;
      }
    }

    return word;
  }).join('');

  // STEP 3: Check two-word combos like "mother fucker", "son of bitch"
  let finalResult = filtered;
  const wordList = text.toLowerCase().split(/\s+/);
  for (let i = 0; i < wordList.length - 1; i++) {
    const combo = wordList[i] + wordList[i + 1];
    if (isBad(combo)) {
      beeped = true;
      const regex = new RegExp(`(${wordList[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(\\s+)(${wordList[i + 1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
      finalResult = finalResult.replace(regex, (m, w1, space, w2) => w1[0] + '*'.repeat(w1.length - 1) + space + w2[0] + '*'.repeat(w2.length - 1));
    }
  }

  return { text: finalResult, beeped };
}

async function seedAdmin() {
  const hash = await bcrypt.hash('admin123', 10);
  const adminId = ++userIdCounter;
  users.set('admin@speakapp.io', {
    id: adminId, email: 'admin@speakapp.io', password_hash: hash,
    name: 'Admin', role: 'superadmin'
  });
  console.log('✅ Admin ready: admin@speakapp.io / admin123');
}

// ─── Room helpers ────────────────────────────────────────────────────────────
function makeCode() {
  const c = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) code += c[Math.floor(Math.random() * c.length)];
  return code;
}

function getRoom(id) { return typeof id === 'string' && id ? rooms.get(id.toUpperCase()) : null; }

// Short, safe text from anything a client sends
const str = (v, max = 200) => (typeof v === 'string' ? v : '').trim().slice(0, max);

// Unique, increasing ids for transcript entries (several can share a millisecond)
let entrySeq = 0;
const entryId = () => Date.now() * 1000 + (entrySeq = (entrySeq + 1) % 1000);

function roomJSON(r) {
  if (!r) return null;
  return {
    id: r.id, name: r.name, hostName: r.hostName, status: r.status,
    queue: r.queue.map(q => ({ id: q.id, name: q.name, question: q.question || '', linkedin: q.linkedin || '' })),
    currentSpeaker: r.currentSpeaker ? { id: r.currentSpeaker.id, name: r.currentSpeaker.name, question: r.currentSpeaker.question || '', linkedin: r.currentSpeaker.linkedin || '', lang: r.currentSpeaker.lang || '' } : null,
    attendeeCount: r.attendees.size,
    pendingJoins: Array.from(r.pendingJoins?.entries() || []).map(([id, p]) => ({ id, name: p.name, linkedin: p.linkedin || '' })),
    transcript: r.transcript.slice(-50)
  };
}

// ─── Express ─────────────────────────────────────────────────────────────────
const app = express();
const server = http.createServer(app);

app.use(cors({ origin: true, credentials: true }));
app.use(express.json());

// A phone that opens the plain-http address can never use its microphone, so
// when the local https port is up, send page loads there. Never applies to
// localhost (already a secure context) or to requests arriving via a proxy/tunnel.
app.use((req, res, next) => {
  if (!localHttpsReady || req.secure || req.method !== 'GET') return next();
  if (req.headers['x-forwarded-proto'] || req.headers['x-forwarded-for']) return next();
  if (req.path.startsWith('/api/') || req.path.startsWith('/socket.io/')) return next();
  const host = String(req.headers.host || '').replace(/:\d+$/, '');
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return next();
  res.redirect(302, `https://${host}:${HTTPS_PORT}${req.originalUrl}`);
});

// Serve built frontend
if (fs.existsSync(CLIENT_DIST)) {
  app.use(express.static(CLIENT_DIST));
  console.log('📁 Serving frontend from:', CLIENT_DIST);
}

// ─── Socket.IO ───────────────────────────────────────────────────────────────
const io = new Server(server, {
  cors: { origin: true, credentials: true },
  transports: ['websocket', 'polling'],
  pingTimeout: 30000,
  pingInterval: 15000,
  maxHttpBufferSize: 1e6, // 1MB max message
  connectionStateRecovery: {
    maxDisconnectionDuration: 2 * 60 * 1000, // 2 min recovery window
    skipMiddlewares: true,
  },
});

// ─── Stale room cleanup (every 30 min) ──────────────────────────────────────
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const hostOnline = !!io.sockets.sockets.get(room.hostSocketId)?.connected;
    if (room.status === 'ended' || (now - room.createdAt > ROOM_STALE_MS && room.attendees.size === 0 && !hostOnline)) {
      rooms.delete(code);
      console.log(`🧹 Cleaned stale room ${code}`);
    }
  }
}, 30 * 60 * 1000);

// ─── Auth helpers ────────────────────────────────────────────────────────────
function authMiddleware(req) {
  const h = req.headers.authorization;
  if (!h || !h.startsWith('Bearer ')) return null;
  try { return jwt.verify(h.split(' ')[1], JWT_SECRET); } catch { return null; }
}

// ─── REST API ────────────────────────────────────────────────────────────────
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', rooms: rooms.size, users: users.size, uptime: Math.floor(process.uptime()) });
});

// Where should the QR code point? (see the "Where guests reach this server" notes)
app.get('/api/net-info', async (_req, res) => {
  if (!IS_HOSTED) await detectPrimaryIP();
  const ip = lanIP();
  res.json({
    hosted: IS_HOSTED,
    publicUrl: PUBLIC_URL || null,
    lanHttpsUrl: localHttpsReady && ip ? `https://${ip}:${HTTPS_PORT}` : null,
  });
});

// ─── ICE servers for WebRTC ──────────────────────────────────────────────────
// STUN is free and always included. TURN (needed for a *direct* link between
// strict networks) is optional: without it the app relays the speaker's audio
// through this server instead, so the host always hears the guest.
// TURN credentials are only given to the host and the current speaker.
// Configure any ONE of these in the environment to add TURN:
//   TURN_URLS (comma separated) + TURN_USERNAME + TURN_CREDENTIAL
//   METERED_DOMAIN (e.g. myapp.metered.live) + METERED_API_KEY
//   CLOUDFLARE_TURN_KEY_ID + CLOUDFLARE_TURN_API_TOKEN
const STUN_SERVERS = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
];
let turnCache = { until: 0, servers: [] };
let turnInflight = null;

function fetchTurnServers() {
  if (Date.now() < turnCache.until) return Promise.resolve(turnCache.servers);
  if (!turnInflight) turnInflight = loadTurnServers().finally(() => { turnInflight = null; });
  return turnInflight;
}

async function loadTurnServers() {
  const servers = [];
  let failed = false;
  if (process.env.TURN_URLS && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
    servers.push({
      urls: process.env.TURN_URLS.split(',').map(u => u.trim()).filter(Boolean),
      username: process.env.TURN_USERNAME,
      credential: process.env.TURN_CREDENTIAL,
    });
  }
  try {
    if (process.env.METERED_DOMAIN && process.env.METERED_API_KEY) {
      const r = await fetch(`https://${process.env.METERED_DOMAIN}/api/v1/turn/credentials?apiKey=${encodeURIComponent(process.env.METERED_API_KEY)}`,
        { signal: AbortSignal.timeout(4000) });
      if (r.ok) {
        const list = await r.json();
        if (Array.isArray(list)) servers.push(...list.filter(x => String(x.urls).includes('turn')));
      } else { failed = true; console.warn('⚠️  Metered TURN credentials failed: HTTP', r.status); }
    }
  } catch (e) { failed = true; console.warn('⚠️  Metered TURN credentials failed:', e.message); }
  try {
    if (process.env.CLOUDFLARE_TURN_KEY_ID && process.env.CLOUDFLARE_TURN_API_TOKEN) {
      const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${process.env.CLOUDFLARE_TURN_KEY_ID}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.CLOUDFLARE_TURN_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 3600 }),
        signal: AbortSignal.timeout(4000),
      });
      if (r.ok) {
        const j = await r.json();
        const list = Array.isArray(j.iceServers) ? j.iceServers : [j.iceServers];
        servers.push(...list.filter(x => x && JSON.stringify(x.urls).includes('turn')));
      } else { failed = true; console.warn('⚠️  Cloudflare TURN credentials failed: HTTP', r.status); }
    }
  } catch (e) { failed = true; console.warn('⚠️  Cloudflare TURN credentials failed:', e.message); }
  // A provider that failed is asked again soon; a good answer is kept 10 minutes.
  turnCache = { until: Date.now() + (failed ? 30 * 1000 : 10 * 60 * 1000), servers };
  return servers;
}

// Public route: STUN only. TURN credentials cost money and are handed out only
// over the socket ("get_ice") to the host and the current speaker of a room.
app.get('/api/ice', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ iceServers: STUN_SERVERS, hasTurn: false });
});

// ─── Translation ─────────────────────────────────────────────────────────────
// Google first (best quality, detects the spoken language), MyMemory second.
// A caption is never replaced by a service's error message: if nothing usable
// comes back, the original text is returned.
const LANG_CODE = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/;

// The app's language codes → what each service calls them.
const GOOGLE_CODE = { zh: 'zh-CN', he: 'iw', tl: 'tl', no: 'no' };
const MYMEMORY_CODE = { no: 'nb', lb: 'de', zh: 'zh-CN' };

// Everyone in a room asks for the same sentences, so each (sentence, language)
// pair is translated once and shared: by listeners asking at the same moment
// (one request in flight) and by those asking later (kept for an hour).
const translationCache = new Map(); // key → { at, value } | { promise }
const TRANSLATION_TTL = 60 * 60 * 1000;
const TRANSLATION_MAX = 4000;

function translateText(text, target, source) {
  const key = `${target}|${source || ''}|${text}`;
  const hit = translationCache.get(key);
  if (hit) {
    if (hit.promise) return hit.promise;
    if (Date.now() - hit.at < TRANSLATION_TTL) return Promise.resolve(hit.value);
    translationCache.delete(key);
  }
  const promise = fetchTranslation(text, target, source).then((value) => {
    // Only real answers are kept; a failed lookup is tried again next time.
    if (value.source === 'none') translationCache.delete(key);
    else {
      translationCache.set(key, { at: Date.now(), value });
      if (translationCache.size > TRANSLATION_MAX) {
        // Maps keep insertion order: drop the oldest tenth.
        let n = Math.ceil(TRANSLATION_MAX / 10);
        for (const k of translationCache.keys()) { if (n-- <= 0) break; translationCache.delete(k); }
      }
    }
    return value;
  }, (e) => { translationCache.delete(key); throw e; });
  translationCache.set(key, { promise });
  return promise;
}

async function fetchTranslation(text, target, source) {
  const tl = GOOGLE_CODE[target] || target;
  // The spoken language is passed on when known (short sentences are easy to
  // misjudge); otherwise the service works it out.
  const sl = source ? (GOOGLE_CODE[source] || source) : 'auto';
  for (const from of sl === 'auto' ? ['auto'] : [sl, 'auto']) {
    try {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${from}&tl=${tl}&dt=t&q=${encodeURIComponent(text.slice(0, 1000))}`;
      const gRes = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (gRes.ok) {
        const d = await gRes.json();
        const translated = Array.isArray(d?.[0]) ? d[0].map(s => (s && s[0]) || '').join('') : '';
        // Same text back usually means it was already in the listener's
        // language. If we named the spoken language and nothing changed, the
        // guess may have been wrong: let the service detect it instead.
        if (translated && (from === 'auto' || translated.trim() !== text.trim())) return { translated, source: 'google' };
      }
    } catch (e) { console.log('Google translate failed:', e.message); }
  }

  try {
    const mmTl = MYMEMORY_CODE[target] || target;
    const mmSl = source ? (MYMEMORY_CODE[source] || source) : 'Autodetect';
    const mmRes = await fetch(`https://api.mymemory.translated.net/get?q=${encodeURIComponent(text.slice(0, 500))}&langpair=${mmSl}|${mmTl}`,
      { signal: AbortSignal.timeout(5000) });
    if (mmRes.ok) {
      const d = await mmRes.json();
      const result = d.responseData?.translatedText;
      const ok = Number(d.responseStatus) === 200 && typeof result === 'string' && result &&
        !/MYMEMORY WARNING|INVALID (SOURCE|TARGET) LANGUAGE|QUERY LENGTH LIMIT|NO QUERY SPECIFIED|PLEASE SELECT TWO DISTINCT LANGUAGES/i.test(result);
      if (ok) return { translated: result, source: 'mymemory' };
    }
  } catch (e) { console.log('MyMemory failed:', e.message); }

  return { translated: text, source: 'none' };
}

// Optional "source" (the spoken language) on both translation routes.
const sourceLang = (v) => { const c = str(v, 12); return LANG_CODE.test(c) ? c : ''; };

// Translation proxy (avoids CORS issues with Google Translate)
app.post('/api/translate', async (req, res) => {
  const text = str(req.body?.text, 2000);
  const target = str(req.body?.target, 12);
  if (!text || !LANG_CODE.test(target)) return res.status(400).json({ error: 'text and target required' });
  try {
    res.json(await translateText(text, target, sourceLang(req.body?.source)));
  } catch (e) {
    console.error('Translation error:', e);
    res.json({ translated: text, source: 'error' });
  }
});

// Translate original text and then apply profanity filter to the translation
app.post('/api/translate-filter', async (req, res) => {
  const text = str(req.body?.text, 2000);
  const target = str(req.body?.target, 12);
  if (!text || !LANG_CODE.test(target)) return res.status(400).json({ error: 'text and target required' });
  try {
    const { translated } = await translateText(text, target, sourceLang(req.body?.source));
    const { text: filtered, beeped } = filterProfanity(translated, target);
    res.json({ translated: filtered, beeped, source: 'filtered' });
  } catch (e) {
    console.error('Translate-filter error:', e);
    res.json({ translated: text, beeped: false, source: 'error' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });

    const user = users.get(email.toLowerCase().trim());
    if (!user) return res.status(401).json({ error: 'Invalid email or password' });

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) return res.status(401).json({ error: 'Invalid email or password' });

    const token = jwt.sign({ userId: user.id, email: user.email, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, user: { id: user.id, email: user.email, name: user.name, role: user.role } });
  } catch (err) {
    console.error('Login error:', err.message);
    res.status(500).json({ error: 'Login failed' });
  }
});

app.post('/api/auth/register', async (req, res) => {
  try {
    const { email, password, name } = req.body;
    if (!email || !password || !name) return res.status(400).json({ error: 'All fields required' });
    if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });

    const key = email.toLowerCase().trim();
    if (users.has(key)) return res.status(409).json({ error: 'Email already registered' });

    const hash = await bcrypt.hash(password, 10);
    const user = { id: ++userIdCounter, email: key, password_hash: hash, name: name.trim(), role: 'user' };
    users.set(key, user);

    const token = jwt.sign({ userId: user.id, email: user.email, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, user: { id: user.id, email: user.email, name: user.name, role: user.role } });
  } catch (err) {
    console.error('Register error:', err.message);
    res.status(500).json({ error: 'Registration failed' });
  }
});

app.get('/api/auth/me', (req, res) => {
  const decoded = authMiddleware(req);
  if (!decoded) return res.status(401).json({ error: 'Not authenticated' });

  for (const u of users.values()) {
    if (u.id === decoded.userId) {
      return res.json({ user: { id: u.id, email: u.email, name: u.name, role: u.role } });
    }
  }
  res.status(404).json({ error: 'User not found' });
});

app.get('/api/admin/stats', (req, res) => {
  const decoded = authMiddleware(req);
  if (!decoded) return res.status(401).json({ error: 'Not authenticated' });
  if (!['admin', 'superadmin'].includes(decoded.role)) return res.status(403).json({ error: 'Admin only' });

  res.json({ totalUsers: users.size, totalEvents: events.length, activeEvents: rooms.size });
});

// ─── Session Network Isolation ──────────────────────────────────────────────
// Mini Militia model: each room = isolated network. Host = gateway node.
// All audio/signaling scoped strictly to room. No cross-room leakage.
//
// Topology per room:
//   [Attendee 1] ──┐
//   [Attendee 2] ──┤── Socket.IO Room ── [Host] ── [Presenter]
//   [Attendee N] ──┘
//
// Rules:
// 1. Every event validates roomId + sender membership
// 2. Audio frames ONLY from currentSpeaker → host (never broadcast)
// 3. WebRTC signals are point-to-point within room
// 4. Attendees CANNOT send to other attendees
// 5. Socket can only be in ONE room at a time

function validateRoomMember(socket, roomId) {
  const room = getRoom(roomId);
  if (!room || room.status !== 'active') return null;
  const isHost = socket.id === room.hostSocketId;
  const isAttendee = room.attendees.has(socket.id);
  const isPresenter = socket.isPresenter && socket.roomId === room.id;
  if (!isHost && !isAttendee && !isPresenter) return null;
  return room;
}

function validateHost(socket, roomId) {
  const room = getRoom(roomId);
  if (!room || room.status !== 'active' || socket.id !== room.hostSocketId) return null;
  return room;
}

function validateSpeaker(socket, roomId) {
  const room = getRoom(roomId);
  if (!room || room.status !== 'active' || !room.currentSpeaker || room.currentSpeaker.id !== socket.id) return null;
  return room;
}

// ─── Socket.IO handlers ─────────────────────────────────────────────────────
const HOST_GRACE_MS = 30000; // how long a room waits for a host whose connection dropped

function endRoom(room, reason) {
  if (!room || room.status === 'ended') return;
  room.status = 'ended';
  if (room._hostGraceTimer) { clearTimeout(room._hostGraceTimer); room._hostGraceTimer = null; }
  io.to(room.id).emit('event_ended', reason ? { roomId: room.id, reason } : { roomId: room.id });
  // Clean up all socket metadata for this room
  for (const [sid, meta] of socketMeta) {
    if (meta.roomId === room.id) socketMeta.delete(sid);
  }
  setTimeout(() => rooms.delete(room.id), 5000);
}

// A guest leaves a room: Exit button, joining another room, or a lost connection.
function removeAttendee(socketId, room) {
  room.attendees.delete(socketId);
  room.pendingJoins?.delete(socketId);
  room.queue = room.queue.filter(q => q.id !== socketId);
  if (room.currentSpeaker?.id === socketId) {
    const speakerName = room.currentSpeaker.name;
    room.currentSpeaker = null;
    io.to(room.id).emit('speech_ended', { speakerName });
  }
  io.to(room.id).emit('room_data', roomJSON(room));
}

// Leave whatever room this socket is currently part of (as host or as guest).
function leaveCurrentRoom(socket, exceptRoomId) {
  const prev = getRoom(socket.roomId);
  if (!prev || prev.id === exceptRoomId) return;
  socket.leave(prev.id);
  if (prev.hostSocketId === socket.id) {
    if (prev.status === 'active') endRoom(prev, 'The host left the event');
  } else if (prev.attendees.has(socket.id)) {
    removeAttendee(socket.id, prev);
  }
  socketMeta.delete(socket.id);
  socket.roomId = null;
  socket.isHost = false;
}

io.on('connection', (socket) => {
  console.log(`🔌 +${socket.id.slice(0, 8)}`);

  // One malformed message must never take the server (and every room on it)
  // down, so every handler runs inside this guard.
  const on = (ev, fn) => socket.on(ev, (...args) => {
    const bad = (e) => console.warn(`⚠️  Ignored bad "${ev}" from ${socket.id.slice(0, 6)}: ${e?.message || e}`);
    try {
      const r = fn(...args);
      if (r && typeof r.catch === 'function') r.catch(bad);
    } catch (e) { bad(e); }
  });

  on('create_event', (data) => {
    // One connection hosts one event: starting another closes the previous one.
    leaveCurrentRoom(socket);

    let code = makeCode();
    while (rooms.has(code)) code = makeCode();

    const room = {
      id: code, name: str(data?.name, 80) || 'Untitled', hostSocketId: socket.id,
      // Secret known only to the host's browser; needed to take the host seat
      // again after a reconnect, so nobody else can claim it.
      hostKey: crypto.randomBytes(16).toString('hex'),
      hostName: str(data?.hostName, 60) || 'Host', status: 'active',
      queue: [], currentSpeaker: null, attendees: new Map(), transcript: [],
      pendingJoins: new Map(), // waiting room: socketId → { name, linkedin, requestedAt }
      createdAt: Date.now(),
    };
    rooms.set(code, room);
    events.push({ code, name: room.name, host: room.hostName, ts: new Date() });

    socket.join(code);
    socket.roomId = code;
    socket.isHost = true;
    socketMeta.set(socket.id, { roomId: code, role: 'host' });
    socket.emit('event_created', { ...roomJSON(room), hostKey: room.hostKey });
    console.log(`✅ Event ${code}: "${room.name}"`);
  });

  on('end_event', (roomId) => {
    const room = validateHost(socket, roomId);
    if (room) endRoom(room);
  });

  on('join_room_attendee', ({ roomId, user } = {}) => {
    const room = getRoom(roomId);
    if (!room) return socket.emit('error', 'Room not found. Check the code.');
    if (room.status === 'ended') return socket.emit('error', 'This event has ended');
    if (socket.id === room.hostSocketId) return; // the host is not a guest of their own event

    // ── Network isolation: leave any previous room first ──
    leaveCurrentRoom(socket, room.id);

    const userName = str(user?.name, 60) || 'Guest';
    const userLinkedin = str(user?.linkedin, 200);
    // Optional: the language the guest will speak ('' = detect it from their voice)
    const userLang = sourceLang(user?.lang);

    // Guests enter directly after submitting the join form.
    room.attendees.set(socket.id, { id: socket.id, name: userName, linkedin: userLinkedin, lang: userLang });
    socket.roomId = room.id;
    socket.isHost = false;
    socketMeta.set(socket.id, { roomId: room.id, role: 'attendee', userName, userLinkedin });
    socket.join(room.id);
    socket.emit('join_approved', roomJSON(room));
    io.to(room.id).emit('room_data', roomJSON(room));
    console.log(`✅ ${userName} joined → ${room.id}`);
  });

  // Guest pressed Exit
  on('leave_room', (roomId) => {
    const room = getRoom(roomId);
    if (!room || !room.attendees.has(socket.id)) return;
    leaveCurrentRoom(socket);
  });

  // ── Host approves a pending join ──
  on('approve_join', ({ roomId, userId } = {}) => {
    const room = validateHost(socket, roomId);
    if (!room) return;
    const pending = room.pendingJoins.get(userId);
    if (!pending) return;

    // Move from pending to attendees
    room.pendingJoins.delete(userId);
    room.attendees.set(userId, { id: userId, name: pending.name, linkedin: pending.linkedin || '' });
    socketMeta.set(userId, { roomId: room.id, role: 'attendee', userName: pending.name, userLinkedin: pending.linkedin });

    // Tell guest they're approved — send full room data
    io.to(userId).emit('join_approved', roomJSON(room));
    io.to(room.id).emit('room_data', roomJSON(room));
    console.log(`✅ ${pending.name} approved → ${room.id}`);
  });

  // ── Host rejects a pending join ──
  on('reject_join', ({ roomId, userId } = {}) => {
    const room = validateHost(socket, roomId);
    if (!room) return;
    const pending = room.pendingJoins.get(userId);
    if (!pending) return;

    room.pendingJoins.delete(userId);
    socketMeta.delete(userId);
    io.to(userId).emit('join_rejected', { reason: 'Host declined your request' });
    // Remove from socket.io room
    const targetSocket = io.sockets.sockets.get(userId);
    if (targetSocket) { targetSocket.leave(room.id); targetSocket.roomId = null; }
    io.to(room.hostSocketId).emit('room_data', roomJSON(room));
    console.log(`❌ ${pending.name} rejected from ${room.id}`);
  });

  // Host reconnection — re-claim the host seat after the connection changed.
  // Allowed only for the same connection coming back, or with the secret key
  // the host's browser received when it created the event.
  on('host_rejoin', ({ roomId, hostKey } = {}) => {
    const room = getRoom(roomId);
    if (!room || room.status === 'ended') return socket.emit('error', 'Room not found or ended');
    const sameSocket = socket.id === room.hostSocketId;
    const keyOk = typeof hostKey === 'string' && hostKey.length === room.hostKey.length &&
      crypto.timingSafeEqual(Buffer.from(hostKey), Buffer.from(room.hostKey));
    if (!sameSocket && !keyOk) {
      console.warn(`⚠️  host_rejoin refused for ${room.id} from ${socket.id.slice(0, 6)}`);
      return;
    }
    // Cancel grace period timer
    if (room._hostGraceTimer) { clearTimeout(room._hostGraceTimer); room._hostGraceTimer = null; }
    room._hostDisconnectedAt = null;
    // Retire the previous connection so its late "disconnect" cannot end the event
    const prevId = room.hostSocketId;
    if (prevId !== socket.id) {
      const old = io.sockets.sockets.get(prevId);
      if (old) { old.leave(room.id); old.isHost = false; old.roomId = null; }
      socketMeta.delete(prevId);
    }
    // Update host socket
    room.hostSocketId = socket.id;
    socket.join(room.id);
    socket.roomId = room.id;
    socket.isHost = true;
    socketMeta.set(socket.id, { roomId: room.id, role: 'host' });
    socket.emit('room_data', roomJSON(room));
    // Re-send transcript history
    room.transcript.slice(-50).forEach(e => socket.emit('transcript_update', e));
    // Notify attendees host is back
    io.to(room.id).emit('host_reconnected');
    console.log(`🔄 Host rejoined ${room.id}`);
  });

  // Presenter (projection display) — passive observer that joins the socket
  // room so it receives room_data / transcript_update broadcasts, but is NOT
  // counted as an attendee and cannot take the floor.
  on('presenter_join', ({ roomId } = {}) => {
    const room = getRoom(roomId);
    if (!room) return socket.emit('error', 'Room not found for presenter.');
    if (room.status === 'ended') return socket.emit('error', 'This event has ended');
    socket.join(room.id);
    socket.isPresenter = true;
    socket.emit('room_data', roomJSON(room));
    console.log(`📺 Presenter display joined ${room.id}`);
  });

  // Only a guest who is in the room can queue, and always under the name
  // they joined with.
  const queueUp = (roomId, question) => {
    const room = getRoom(roomId);
    const attendee = room?.attendees.get(socket.id);
    if (!attendee || room.status !== 'active') return;
    if (room.currentSpeaker?.id === socket.id || room.queue.some(q => q.id === socket.id)) return;
    room.queue.push({ id: socket.id, name: attendee.name, question, linkedin: attendee.linkedin || '', lang: attendee.lang || '' });
    io.to(room.id).emit('room_data', roomJSON(room));
  };
  on('join_queue', ({ roomId } = {}) => queueUp(roomId, ''));
  on('rejoin_queue', ({ roomId } = {}) => queueUp(roomId, '(Follow-up)'));

  on('leave_queue', (roomId) => {
    const room = getRoom(roomId);
    if (!room || !room.queue.some(q => q.id === socket.id)) return;
    room.queue = room.queue.filter(q => q.id !== socket.id);
    io.to(room.id).emit('room_data', roomJSON(room));
  });

  on('submit_question', ({ roomId, text } = {}) => {
    const room = getRoom(roomId);
    if (!room) return;
    const entry = room.queue.find(q => q.id === socket.id);
    if (entry) {
      // Apply profanity filter to submitted questions
      const { text: cleanText } = filterProfanity(str(text, 500));
      entry.question = cleanText;
      io.to(room.id).emit('room_data', roomJSON(room));
    }
  });

  on('grant_floor', ({ roomId, userId } = {}) => {
    const room = validateHost(socket, roomId);
    if (!room || room.currentSpeaker) return;
    const idx = room.queue.findIndex(q => q.id === userId);
    if (idx < 0) return;
    room.currentSpeaker = room.queue.splice(idx, 1)[0];
    io.to(room.id).emit('room_data', roomJSON(room));
    io.to(userId).emit('floor_granted');
    console.log(`🎤 ${room.currentSpeaker.name} speaking in ${room.id}`);
  });

  // A turn is ended by the host or by the speaker themselves — nobody else.
  on('end_speech', (roomId) => {
    const room = getRoom(roomId);
    if (!room || !room.currentSpeaker) return;
    if (socket.id !== room.hostSocketId && socket.id !== room.currentSpeaker.id) return;
    const speaker = room.currentSpeaker;
    room.currentSpeaker = null;
    io.to(room.id).emit('room_data', roomJSON(room));
    io.to(room.id).emit('speech_ended', { speakerName: speaker.name });
    // Notify the speaker they can request follow-up (re-join queue)
    io.to(speaker.id).emit('speech_done_can_rejoin');
  });

  on('remove_from_queue', ({ roomId, userId } = {}) => {
    const room = validateHost(socket, roomId);
    if (!room || typeof userId !== 'string') return;
    room.queue = room.queue.filter(q => q.id !== userId);
    io.to(userId).emit('removed_from_queue');
    io.to(room.id).emit('room_data', roomJSON(room));
  });

  on('remove_speaker', (roomId) => {
    const room = validateHost(socket, roomId);
    if (!room || !room.currentSpeaker) return;
    const speakerId = room.currentSpeaker.id;
    const speakerName = room.currentSpeaker.name;
    room.currentSpeaker = null;
    io.to(speakerId).emit('speech_ended', { speakerName });
    io.to(speakerId).emit('removed_from_speaking');
    io.to(room.id).emit('room_data', roomJSON(room));
  });

  // Only the current speaker can ask for a follow-up…
  on('signal_followup', (roomId) => {
    const room = validateSpeaker(socket, roomId);
    if (room) io.to(room.hostSocketId).emit('followup_signal', { speakerName: room.currentSpeaker.name });
  });

  // …and only the host can answer it.
  on('followup_response', ({ roomId, approved } = {}) => {
    const room = validateHost(socket, roomId);
    if (!room?.currentSpeaker) return;
    if (approved) {
      io.to(room.currentSpeaker.id).emit('followup_approved');
    } else {
      const speaker = room.currentSpeaker;
      io.to(speaker.id).emit('followup_declined');
      room.currentSpeaker = null;
      // Re-add speaker to end of queue
      const attendee = room.attendees.get(speaker.id);
      room.queue.push({ id: speaker.id, name: speaker.name, question: '(Follow-up)', linkedin: attendee?.linkedin || speaker.linkedin || '', lang: attendee?.lang || speaker.lang || '' });
      io.to(room.id).emit('room_data', roomJSON(room));
    }
  });

  // Reactions come only from people who are in the room.
  on('send_reaction', ({ roomId, emoji } = {}) => {
    const room = validateRoomMember(socket, roomId);
    const e = str(emoji, 16);
    if (room && e) io.to(room.id).emit('reaction_received', e);
  });

  // ─── WebRTC signaling (room-isolated P2P, strict validation) ─────────
  // Network isolation rules:
  // - Offers: ONLY attendee → host (never attendee → attendee)
  // - Answers: ONLY host → specific attendee
  // - ICE: point-to-point within room, verified membership
  // - Audio frames: ONLY currentSpeaker → host
  on('webrtc_offer', ({ roomId, offer } = {}) => {
    const room = validateRoomMember(socket, roomId);
    if (!room) return console.warn(`⚠️ WebRTC offer rejected: ${socket.id.slice(0, 6)} not in ${roomId}`);
    // Only the current speaker sends offers (to the host). Anyone else's offer
    // would replace the live speaker's audio link on the host.
    if (socket.id === room.hostSocketId) return; // host doesn't send offers
    if (room.currentSpeaker?.id !== socket.id) return;
    console.log(`📡 Offer: ${socket.id.slice(0, 6)} → host [${roomId}]`);
    io.to(room.hostSocketId).emit('webrtc_offer', { from: socket.id, offer, roomId: room.id });
  });

  on('webrtc_answer', ({ to, answer, roomId } = {}) => {
    if (typeof to !== 'string' || !to) return;
    const room = validateHost(socket, roomId);
    if (!room) return; // only host sends answers
    // Verify target is in this room
    if (!room.attendees.has(to)) return;
    console.log(`📡 Answer: host → ${to.slice(0, 6)} [${roomId}]`);
    io.to(to).emit('webrtc_answer', { from: socket.id, answer });
  });

  on('webrtc_ice', ({ candidate, to, roomId } = {}) => {
    if (!candidate) return;
    const room = validateRoomMember(socket, roomId);
    if (!room) return;
    // Route: attendee→host or host→specific attendee (NEVER attendee→attendee)
    const isHost = socket.id === room.hostSocketId;
    if (!isHost && room.currentSpeaker?.id !== socket.id) return; // only the speaker has a link
    const target = isHost ? to : room.hostSocketId; // attendees always send to host
    if (typeof target !== 'string' || !target) return;
    // Verify target is in room
    const targetInRoom = target === room.hostSocketId || room.attendees.has(target);
    if (targetInRoom) {
      io.to(target).emit('webrtc_ice', { from: socket.id, candidate });
    }
  });

  // WebRTC renegotiation — attendee requests new offer/answer cycle
  on('webrtc_renegotiate', ({ roomId } = {}) => {
    const room = validateSpeaker(socket, roomId);
    if (!room) return;
    // Tell attendee to create a new offer
    io.to(socket.id).emit('webrtc_renegotiate_ack');
    console.log(`🔄 Renegotiation requested in ${roomId}`);
  });

  // ICE servers for a direct link. TURN credentials (when configured) go only
  // to the two ends of a live audio link: the host and the current speaker.
  on('get_ice', async (msg, cb) => {
    if (typeof cb !== 'function') return;
    const room = validateRoomMember(socket, msg?.roomId);
    const allowed = !!room && (socket.id === room.hostSocketId || room.currentSpeaker?.id === socket.id);
    let turn = [];
    if (allowed) {
      try { turn = await fetchTurnServers(); } catch { /* STUN only */ }
    }
    cb({ iceServers: [...STUN_SERVERS, ...turn], hasTurn: turn.length > 0 });
  });

  // ─── Audio relay (guaranteed path) ───────────────────────────────────
  // When the speaker's phone and the host cannot form a direct WebRTC link
  // (strict Wi-Fi, mobile data, no TURN), the phone sends small PCM frames
  // here and we pass them straight to the host. Only the current speaker may
  // send, and frames go only to the host of that speaker's room.
  let frameWindow = 0;
  let frameCount = 0;
  on('audio_frame', (frame) => {
    if (!frame || typeof frame !== 'object') return;
    const room = validateSpeaker(socket, frame.roomId);
    if (!room) return;
    // A frame is 40 ms of 16-bit audio: 1280 bytes at 16 kHz. Refuse anything else.
    const data = frame.data;
    if (!Buffer.isBuffer(data) || data.length < 2 || data.length > 4096 || data.length % 2) return;
    // Real phones send 25 frames a second; cap what one connection can push.
    const now = Date.now();
    if (now - frameWindow >= 1000) { frameWindow = now; frameCount = 0; }
    if (++frameCount > 60) return;

    const seq = Number.isInteger(frame.seq) ? frame.seq : 0;
    const rate = [8000, 12000, 16000, 24000, 48000].includes(frame.rate) ? frame.rate : 16000;
    const host = io.sockets.sockets.get(room.hostSocketId);
    const hostOnline = !!host?.connected;
    // Sent as an ordinary message: "volatile" would throw away most of a burst
    // (phones on mobile data deliver frames in bursts). The server stamps each
    // frame so the host can discard any that arrive old, e.g. frames replayed
    // after the host's connection dropped and came back.
    if (hostOnline) host.emit('audio_frame', { seq, rate, t: now, data });
    // Tell the phone how far its audio has got, so it can hold back on a slow
    // link instead of letting the delay grow, and can show the truth on screen.
    if (seq % 5 === 0 || frame.ack === true) socket.emit('audio_ack', { seq, host: hostOnline });
  });

  // The host stopped receiving the direct link's audio: ask the speaker's
  // phone to send through the relay right away.
  on('need_relay', ({ roomId } = {}) => {
    const room = validateHost(socket, roomId);
    if (room?.currentSpeaker) io.to(room.currentSpeaker.id).emit('need_relay');
  });

  // The speaker's phone reports what its microphone is doing, so the host can
  // see *why* there is no sound (mic blocked, insecure link, relayed, ...).
  on('speaker_audio_status', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    const room = validateSpeaker(socket, msg.roomId);
    if (!room || !room.hostSocketId) return;
    const allowed = ['starting', 'direct', 'relay', 'insecure', 'unsupported', 'mic-denied', 'no-mic', 'mic-error', 'mic-silent', 'mic-ok', 'stalled'];
    if (!allowed.includes(msg.status)) return;
    io.to(room.hostSocketId).emit('speaker_audio_status', { status: msg.status });
    console.log(`🎧 Speaker audio [${room.id}]: ${msg.status}`);
  });

  // Captions. The host's browser listens to the speaker's audio, writes down
  // what is said and in which language, and sends it here; listeners translate
  // it into their own language. Only the host can post captions.
  //   interim: a live preview of the sentence still being spoken (not stored)
  let interimAt = 0;
  on('transcript_send', ({ roomId, text, speaker, lang, interim, seg } = {}) => {
    const room = validateHost(socket, roomId);
    text = str(text, 2000);
    if (!room || !text) return;

    const name = str(speaker, 60) || room.currentSpeaker?.name || 'Host';
    const spoken = sourceLang(lang);
    const segId = Number.isSafeInteger(seg) ? seg : 0;
    const { text: cleanText, beeped } = filterProfanity(text, spoken);

    if (interim === true) {
      const now = Date.now();
      if (now - interimAt < 250) return; // previews are replaceable: at most 4 a second
      interimAt = now;
      io.to(room.id).emit('transcript_interim', { speaker: name, text: cleanText, lang: spoken, seg: segId, timestamp: now });
      return;
    }

    if (beeped) console.log(`🚫 Profanity filtered [${room.id}]: "${text}" → "${cleanText}"`);
    else console.log(`📝 Transcript [${room.id}] (${spoken || '?'}): ${name}: ${text}`);

    const entry = {
      id: entryId(),
      speaker: name,
      text: cleanText,
      originalText: beeped ? text : undefined, // send original for translation only if beeped
      beeped,
      lang: spoken,
      seg: segId,
      timestamp: Date.now()
    };
    room.transcript.push(entry);
    if (room.transcript.length > 100) room.transcript = room.transcript.slice(-100);
    io.to(room.id).emit('transcript_update', entry);
  });

  on('disconnect', (reason) => {
    console.log(`🔌 -${socket.id.slice(0, 8)} (${reason})`);
    const meta = socketMeta.get(socket.id);
    socketMeta.delete(socket.id);

    const room = getRoom(socket.roomId || meta?.roomId);
    if (!room) return;

    if (socket.isHost || meta?.role === 'host') {
      // An old connection of a host who is already back on a new one, or a
      // room that is already over: nothing to do.
      if (room.hostSocketId !== socket.id || room.status !== 'active') return;
      // Give the host a grace period to reconnect before ending the event
      const goneId = socket.id;
      room._hostDisconnectedAt = Date.now();
      io.to(room.id).emit('host_disconnected');
      console.log(`⏳ Host grace period started for ${room.id} (${HOST_GRACE_MS / 1000}s)`);
      if (room._hostGraceTimer) clearTimeout(room._hostGraceTimer);
      room._hostGraceTimer = setTimeout(() => {
        room._hostGraceTimer = null;
        // Still nobody back in the host seat?
        if (room.hostSocketId === goneId && room._hostDisconnectedAt && room.status === 'active') {
          endRoom(room, 'Host disconnected');
          console.log(`❌ Host didn't return, ending ${room.id}`);
        }
      }, HOST_GRACE_MS);
    } else if (room.attendees.has(socket.id) || room.pendingJoins?.has(socket.id)) {
      removeAttendee(socket.id, room);
    }
    // Presenters just leave silently
  });
});

// ─── SPA fallback (must be AFTER /api routes) ────────────────────────────────
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/') || req.path.startsWith('/socket.io/')) {
    return res.status(404).json({ error: 'Not found' });
  }
  const index = path.join(CLIENT_DIST, 'index.html');
  if (fs.existsSync(index)) return res.sendFile(index);
  res.status(200).send('<h1>SpeakApp</h1><p>Frontend not built. Run: <code>npm run build</code></p>');
});

// ─── Start ───────────────────────────────────────────────────────────────────
function startLocalHttps() {
  if (!WANT_LOCAL_HTTPS) return;
  // Local https is a convenience for testing with phones on the same Wi-Fi.
  // Whatever goes wrong here, the normal http server keeps running.
  try {
    const cert = loadLocalCert();
    if (!cert) return;
    const httpsServer = https.createServer(cert, app);
    httpsServer.on('error', (e) => {
      localHttpsReady = false;
      console.warn(`⚠️  Local https port ${HTTPS_PORT} unavailable (${e.code || e.message}). Phones on Wi-Fi will not get microphone access; set HTTPS_PORT to a free port.`);
    });
    io.attach(httpsServer);
    httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
      localHttpsReady = true;
      console.log(`🔒 Local https for phones on this Wi-Fi: https://${lanIP() || 'localhost'}:${HTTPS_PORT}`);
      console.log('   (phones show a one-time "connection is not private" warning:');
      console.log('    Chrome: Advanced → Proceed.  iPhone Safari: Show Details → visit this website)\n');
    });
  } catch (e) {
    localHttpsReady = false;
    console.warn('⚠️  Local https could not start (delete the .certs folder and restart to rebuild it):', e.message);
  }
}

seedAdmin().then(() => {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`\n🎤 SpeakApp running on port ${PORT}`);
    console.log(`   Host dashboard on this computer: http://localhost:${PORT}\n`);
    detectPrimaryIP().then(startLocalHttps);
  });
});
