/**
 * srp.ts — login com SRP (Secure Remote Password), o fluxo USER_SRP_AUTH do Cognito.
 *
 * Com SRP, a senha NÃO sai do navegador. Na analogia do cofre: em vez de
 * dizer a senha ao porteiro, você resolve uma conta que só quem sabe a senha
 * consegue resolver, e mostra só o resultado. O Cognito confere o resultado
 * com um "verificador" que guardou no cadastro (ele também nunca guarda a
 * senha em si).
 *
 *   1. site → Cognito: InitiateAuth com USER_SRP_AUTH e o número A (público)
 *   2. Cognito → site: desafio PASSWORD_VERIFIER com B, SALT e SECRET_BLOCK
 *   3. site: com a senha, A, B e o salt, calcula uma chave e assina o desafio
 *   4. site → Cognito: RespondToAuthChallenge com a assinatura → tokens
 *
 * A matemática é a do SRP-6a (RFC 5054) com os detalhes do Cognito (grupo de
 * 3072 bits, SHA-256, HKDF com "Caldera Derived Key"), escrita com BigInt e
 * Web Crypto, sem biblioteca. Ajuste feito depois do feedback do Desafio 1:
 * antes, o login mandava a senha ao Cognito (USER_PASSWORD_AUTH).
 */

/** O primo de 3072 bits da RFC 3526 (grupo 15), o mesmo que o Cognito usa. */
const SRP_N = BigInt(
  "0x" +
    "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DD" +
    "EF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED" +
    "EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F" +
    "83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B" +
    "E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183995497CEA956AE515D2261898FA0510" +
    "15728E5A8AAAC42DAD33170D04507A33A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7" +
    "ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864D87602733EC86A64521F2B18177B200C" +
    "BBE117577A615D6C770988C0BAD946E208E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF"
);
const SRP_G = 2n;

/** a^e mod m, por quadrados sucessivos (o BigInt não tem modPow pronto). */
function potenciaModular(base: bigint, expoente: bigint, modulo: bigint): bigint {
  let resultado = 1n;
  let b = ((base % modulo) + modulo) % modulo;
  let e = expoente;
  while (e > 0n) {
    if (e & 1n) resultado = (resultado * b) % modulo;
    b = (b * b) % modulo;
    e >>= 1n;
  }
  return resultado;
}

/**
 * Hexadecimal do jeito que o Cognito espera: número par de dígitos e, se o
 * primeiro dígito for 8 ou mais, um "00" na frente (para não ser lido como
 * número negativo).
 */
function hexComPadding(n: bigint): string {
  let hex = n.toString(16);
  if (hex.length % 2 === 1) hex = "0" + hex;
  else if (/^[89a-f]/i.test(hex)) hex = "00" + hex;
  return hex;
}

const hexParaBytes = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g) ?? [], (par) => parseInt(par, 16));
const bytesParaHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const textoParaBytes = (texto: string): Uint8Array => new TextEncoder().encode(texto);

function juntarBytes(...partes: Uint8Array[]): Uint8Array {
  const total = new Uint8Array(partes.reduce((soma, p) => soma + p.length, 0));
  let posicao = 0;
  for (const parte of partes) {
    total.set(parte, posicao);
    posicao += parte.length;
  }
  return total;
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
}

async function hmacSha256(chave: Uint8Array, mensagem: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", chave as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, mensagem as BufferSource));
}

/** SHA-256 dos BYTES de um texto hexadecimal, devolvido como número. */
const hashDeHex = async (hex: string): Promise<bigint> => BigInt("0x" + bytesParaHex(await sha256(hexParaBytes(hex))));

/** Data no formato que o Cognito exige: "Wed Dec 17 9:05:03 UTC 2026" (dia sem zero à esquerda). */
function carimboDeTempo(agora = new Date()): string {
  const dias = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const meses = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const dois = (n: number) => String(n).padStart(2, "0");
  const hora = `${dois(agora.getUTCHours())}:${dois(agora.getUTCMinutes())}:${dois(agora.getUTCSeconds())}`;
  return `${dias[agora.getUTCDay()]} ${meses[agora.getUTCMonth()]} ${agora.getUTCDate()} ${hora} UTC ${agora.getUTCFullYear()}`;
}

interface InicioSrp {
  /** Segredo desta tentativa de login: fica só na memória. */
  a: bigint;
  /** A = g^a mod N, público: vai para o Cognito no InitiateAuth. */
  A: bigint;
}

/** Passo 1: sorteia o segredo "a" e calcula o número público A. */
function iniciarSrp(): InicioSrp {
  const aleatorio = crypto.getRandomValues(new Uint8Array(128));
  const a = BigInt("0x" + bytesParaHex(aleatorio)) % SRP_N;
  const A = potenciaModular(SRP_G, a, SRP_N);
  if (A % SRP_N === 0n) throw new Error("SRP: A inválido");
  return { a, A };
}

interface DesafioSrp {
  /** USER_ID_FOR_SRP: o nome interno do usuário no User Pool. */
  usuario: string;
  senha: string;
  /** Ex.: "us-east-1_AbCdEf"; o SRP usa só a parte depois do "_". */
  idUserPool: string;
  salt: string;
  srpB: string;
  secretBlock: string;
}

/**
 * Passo 3: com a senha, calcula a chave da sessão SRP e assina o desafio.
 * Devolve a assinatura e o carimbo de tempo que vão no RespondToAuthChallenge.
 */
async function responderDesafioSrp(inicio: InicioSrp, desafio: DesafioSrp): Promise<{ assinatura: string; carimbo: string }> {
  const { a, A } = inicio;
  const B = BigInt("0x" + desafio.srpB);
  if (B % SRP_N === 0n) throw new Error("SRP: B inválido");

  const k = await hashDeHex(hexComPadding(SRP_N) + hexComPadding(SRP_G));
  const u = await hashDeHex(hexComPadding(A) + hexComPadding(B));
  if (u === 0n) throw new Error("SRP: u inválido");

  const nomePool = desafio.idUserPool.split("_")[1];
  const hashUsuarioSenha = bytesParaHex(await sha256(textoParaBytes(`${nomePool}${desafio.usuario}:${desafio.senha}`)));
  const x = await hashDeHex(hexComPadding(BigInt("0x" + desafio.salt)) + hashUsuarioSenha);

  // S = (B - k·g^x)^(a + u·x) mod N: o mesmo número que o Cognito chega pelo outro lado
  const base = (((B - k * potenciaModular(SRP_G, x, SRP_N)) % SRP_N) + SRP_N) % SRP_N;
  const S = potenciaModular(base, a + u * x, SRP_N);

  // HKDF (extrai e expande): a chave de 16 bytes que assina o desafio
  const prk = await hmacSha256(hexParaBytes(hexComPadding(u)), hexParaBytes(hexComPadding(S)));
  const chave = (await hmacSha256(prk, juntarBytes(textoParaBytes("Caldera Derived Key"), Uint8Array.of(1)))).slice(0, 16);

  const carimbo = carimboDeTempo();
  const blocoSecreto = Uint8Array.from(atob(desafio.secretBlock), (c) => c.charCodeAt(0));
  const mensagem = juntarBytes(textoParaBytes(nomePool), textoParaBytes(desafio.usuario), blocoSecreto, textoParaBytes(carimbo));
  const assinatura = btoa(String.fromCharCode(...(await hmacSha256(chave, mensagem))));
  return { assinatura, carimbo };
}
