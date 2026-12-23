/**
 * auth.ts — conversa com o Amazon Cognito (cadastro, confirmação e login).
 *
 * Sem biblioteca: a API do Cognito é um endpoint HTTPS que recebe JSON. Cada
 * ação é um POST com o cabeçalho "X-Amz-Target" dizendo qual operação é
 * (SignUp, ConfirmSignUp, InitiateAuth...). As operações de cadastro e login
 * são "públicas": só pedem o id do app client, que não é segredo.
 *
 * Login com SRP (ts/srp.ts): a senha não sai do navegador, nem para o
 * Cognito. Só o cadastro (SignUp) ainda envia a senha, direto ao Cognito
 * por HTTPS: é assim que ele cria o "verificador" da conta.
 *
 * Depois do login, o refresh token vai UMA vez para /api/sessao, que o guarda
 * num cookie HttpOnly; o ID token fica só na memória da página (ts/shared.ts).
 *
 * A configuração (região e id do app client) vem do js/config.js, gerado
 * pelo CDK no deploy: muda a cada conta, então não fica fixa no código.
 */

interface ConfigPijamoon {
  regiao: string;
  idClienteCognito: string;
  idUserPool: string;
}

/** Erro devolvido pelo Cognito, com o tipo (ex.: "UsernameExistsException"). */
class ErroCognito extends Error {
  constructor(public readonly tipo: string, mensagem: string) {
    super(mensagem);
  }
}

function configPijamoon(): ConfigPijamoon {
  const config = (window as unknown as { PIJAMOON_CONFIG?: ConfigPijamoon }).PIJAMOON_CONFIG;
  if (!config) throw new ErroCognito("SemConfig", "js/config.js não carregou");
  return config;
}

/** Chama uma operação da API do Cognito e devolve o JSON da resposta. */
async function chamarCognito(operacao: string, corpo: Record<string, unknown>): Promise<any> {
  const { regiao, idClienteCognito } = configPijamoon();
  const resposta = await fetch(`https://cognito-idp.${regiao}.amazonaws.com/`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-amz-json-1.1",
      "X-Amz-Target": `AWSCognitoIdentityProviderService.${operacao}`,
    },
    body: JSON.stringify({ ClientId: idClienteCognito, ...corpo }),
  });
  const dados = await resposta.json().catch(() => ({}));
  if (!resposta.ok) {
    // o tipo vem como "com.amazonaws...#UsernameExistsException" ou só o nome
    const tipo = String(dados.__type ?? "Desconhecido").split("#").pop() ?? "Desconhecido";
    throw new ErroCognito(tipo, dados.message ?? "Erro no Cognito");
  }
  return dados;
}

/** Cria a conta. O Cognito manda um código de confirmação para o e-mail. */
async function cadastrar(nome: string, email: string, senha: string): Promise<void> {
  await chamarCognito("SignUp", {
    Username: email,
    Password: senha,
    UserAttributes: [
      { Name: "email", Value: email },
      { Name: "name", Value: nome },
    ],
  });
}

/** Confirma a conta com o código de 6 dígitos que chegou por e-mail. */
async function confirmarCadastro(email: string, codigo: string): Promise<void> {
  await chamarCognito("ConfirmSignUp", { Username: email, ConfirmationCode: codigo });
}

/**
 * Esqueci a senha, passo 1: o Cognito manda um código para o e-mail da conta.
 * Com "preventUserExistenceErrors" ligado no app client, ele responde do
 * mesmo jeito exista a conta ou não: ninguém descobre quem é cliente da loja.
 */
async function pedirCodigoDeSenha(email: string): Promise<void> {
  await chamarCognito("ForgotPassword", { Username: email });
}

/** Esqueci a senha, passo 2: o código do e-mail e a senha nova. */
async function criarSenhaNova(email: string, codigo: string, senha: string): Promise<void> {
  await chamarCognito("ConfirmForgotPassword", { Username: email, ConfirmationCode: codigo, Password: senha });
}

/** Manda um código de confirmação novo. */
async function reenviarCodigo(email: string): Promise<void> {
  await chamarCognito("ResendConfirmationCode", { Username: email });
}

/** Chama uma rota de sessão da loja (o cookie HttpOnly vai e volta sozinho). */
function chamarSessao(caminho: string, corpo?: unknown): Promise<Response> {
  return fetch(caminho, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pijamoon-sessao": "1" },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
}

/**
 * Faz o login com SRP: prova ao Cognito que sabe a senha sem enviá-la.
 * Depois, o refresh token vai para o cookie HttpOnly (/api/sessao) e o
 * ID token fica na memória.
 */
async function entrar(email: string, senha: string): Promise<void> {
  const { idUserPool } = configPijamoon();
  const inicio = iniciarSrp();

  const { ChallengeName, ChallengeParameters: p } = await chamarCognito("InitiateAuth", {
    AuthFlow: "USER_SRP_AUTH",
    AuthParameters: { USERNAME: email, SRP_A: inicio.A.toString(16) },
  });
  if (ChallengeName !== "PASSWORD_VERIFIER") throw new ErroCognito("DesafioInesperado", String(ChallengeName));

  const { assinatura, carimbo } = await responderDesafioSrp(inicio, {
    usuario: p.USER_ID_FOR_SRP,
    senha,
    idUserPool,
    salt: p.SALT,
    srpB: p.SRP_B,
    secretBlock: p.SECRET_BLOCK,
  });

  const { AuthenticationResult } = await chamarCognito("RespondToAuthChallenge", {
    ChallengeName: "PASSWORD_VERIFIER",
    ChallengeResponses: {
      USERNAME: p.USER_ID_FOR_SRP,
      PASSWORD_CLAIM_SECRET_BLOCK: p.SECRET_BLOCK,
      TIMESTAMP: carimbo,
      PASSWORD_CLAIM_SIGNATURE: assinatura,
    },
  });

  // o refresh token passa pelo JavaScript só aqui, uma vez, a caminho do cookie
  const resposta = await chamarSessao("/api/sessao", { refreshToken: AuthenticationResult.RefreshToken });
  if (!resposta.ok) throw new ErroCognito("SessaoNaoGuardada", `/api/sessao respondeu ${resposta.status}`);
  definirSessao(AuthenticationResult.IdToken);
  // o carrinho montado antes do login se junta ao salvo no servidor (ts/carrinho-sync.ts)
  localStorage.setItem("pijamoon_mesclar_carrinho", "1");
}

/** Uma renovação por vez: várias partes da página pedindo o token juntas esperam a mesma. */
let renovacaoEmAndamento: Promise<string | null> | null = null;

/**
 * Pede um ID token novo ao servidor (o cookie HttpOnly vai junto). Quem ainda
 * tem os tokens no formato antigo (localStorage) é migrado: o refresh token
 * antigo vira cookie e sai do localStorage.
 */
async function renovarSessao(): Promise<string | null> {
  let refreshAntigo: string | null = null;
  try {
    refreshAntigo = JSON.parse(localStorage.getItem(CHAVE_SESSAO_ANTIGA) ?? "null")?.refreshToken ?? null;
  } catch {
    refreshAntigo = null;
  }

  try {
    const resposta = refreshAntigo
      ? await chamarSessao("/api/sessao", { refreshToken: refreshAntigo })
      : await chamarSessao("/api/sessao/renovar");
    if (refreshAntigo) localStorage.removeItem(CHAVE_SESSAO_ANTIGA);

    if (resposta.status === 401) {
      sairUsuario(); // a sessão acabou (vencida ou revogada): entra de novo
      return null;
    }
    if (!resposta.ok) return null; // falha passageira: continua logado e tenta na próxima
    const { idToken } = await resposta.json();
    definirSessao(idToken);
    return idToken;
  } catch {
    return null; // sem rede: tenta de novo na próxima chamada
  }
}

/**
 * Devolve um ID token que ainda vale por pelo menos 1 minuto, para mandar à
 * API. Na primeira chamada de cada página (ou com o token vencendo), pede um
 * novo ao servidor. Sem login, ou com a sessão encerrada, devolve null.
 */
async function obterTokenValido(): Promise<string | null> {
  if (!obterUsuario()) return null;
  if (idTokenEmMemoria) {
    const expiraEm = Number(lerClaimsDoToken(idTokenEmMemoria)?.exp ?? 0) * 1000;
    if (expiraEm - Date.now() > 60_000) return idTokenEmMemoria;
  }
  renovacaoEmAndamento ??= renovarSessao().finally(() => {
    renovacaoEmAndamento = null;
  });
  return renovacaoEmAndamento;
}

/** Traduz os erros do Cognito para mensagens que o cliente entende. */
function mensagemDoErro(erro: unknown): string {
  if (!(erro instanceof ErroCognito)) return "Sem conexão com a loja. Confira sua internet e tente de novo.";
  switch (erro.tipo) {
    case "UsernameExistsException":
      return "Já existe uma conta com este e-mail. Tente entrar.";
    case "InvalidPasswordException":
      return "A senha precisa ter pelo menos 8 caracteres, com letras minúsculas e números.";
    case "InvalidParameterException":
      return "Confira os dados: o e-mail precisa ser válido e o nome não pode ficar vazio.";
    case "CodeMismatchException":
      return "Código incorreto. Confira o e-mail e tente de novo.";
    case "ExpiredCodeException":
      return "Este código venceu. Peça um novo.";
    case "NotAuthorizedException":
      return "E-mail ou senha incorretos.";
    case "UserNotConfirmedException":
      return "Falta confirmar o seu e-mail. Digite o código que enviamos.";
    case "LimitExceededException":
    case "TooManyRequestsException":
    case "TooManyFailedAttemptsException":
      return "Muitas tentativas. Espere alguns minutos e tente de novo.";
    case "SessaoNaoGuardada":
      return "Entramos na sua conta, mas não conseguimos guardar o login. Tente de novo em instantes.";
    case "SemConfig":
      return "O login não está disponível neste ambiente (falta o js/config.js).";
    default:
      return "Não foi possível concluir agora. Tente de novo em instantes.";
  }
}
