import * as cdk from 'aws-cdk-lib/core';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import { HttpUserPoolAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { Construct } from 'constructs';
import { funcaoNode } from './funcao';

export interface AutenticacaoProps {
  /** A API da loja, onde entram as rotas de sessão (/api/sessao). */
  readonly api: apigwv2.HttpApi;
}

/**
 * Login da loja com Amazon Cognito.
 *
 * Na analogia da portaria: o User Pool é a recepção, que confere o documento
 * (e-mail e senha) e entrega o crachá (o token JWT). O authorizer é a
 * catraca do API Gateway, que confere o crachá antes de deixar a requisição
 * chegar à Lambda.
 *
 *   site ──(prova SRP da senha)──▶ Cognito ──(tokens)──▶ site
 *   site ──(refresh token, uma vez)──▶ /api/sessao ──▶ cookie HttpOnly
 *   site ──(Authorization: Bearer <ID token>)──▶ API Gateway ──(token válido?)──▶ Lambda
 *
 * Login com SRP (Secure Remote Password): o site prova que sabe a senha sem
 * enviá-la, nem ao Cognito, nem à nossa API. O refresh token (30 dias) fica
 * num cookie HttpOnly que o JavaScript não lê; o ID token (1 hora) fica só
 * na memória da página. Ajustes feitos depois do feedback do Desafio 1.
 */
export class Autenticacao extends Construct {
  public readonly userPool: cognito.UserPool;
  public readonly clienteSite: cognito.UserPoolClient;
  public readonly authorizer: HttpUserPoolAuthorizer;

  constructor(escopo: Construct, id: string, props: AutenticacaoProps) {
    super(escopo, id);

    this.userPool = new cognito.UserPool(this, 'UsuariosLoja', {
      // Plano Lite: cadastro e login com e-mail e senha bastam, e é o mais
      // barato (US$ 0,0055 por usuário ativo no mês; o Essentials é US$ 0,015).
      featurePlan: cognito.FeaturePlan.LITE,
      selfSignUpEnabled: true, // o próprio cliente cria a conta
      signInAliases: { email: true }, // o e-mail é o login
      signInCaseSensitive: false, // "Ana@Exemplo.com" e "ana@exemplo.com" são a mesma conta
      autoVerify: { email: true }, // a conta só vale depois de confirmar o e-mail
      standardAttributes: {
        email: { required: true, mutable: true },
        fullname: { required: true, mutable: true }, // vira a claim "name" do token
      },
      passwordPolicy: {
        minLength: 8,
        requireLowercase: true,
        requireDigits: true,
        requireUppercase: false,
        requireSymbols: false,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      // O e-mail com o código sai pelo envio padrão do Cognito, sem custo e
      // sem configurar o SES (o limite diário é baixo, mas sobra para a demo).
      userVerification: {
        emailSubject: 'Pijamoon: seu código de confirmação',
        emailBody: 'Olá! Seu código para confirmar a conta na Pijamoon é {####}. Bons sonhos! 🌙',
        emailStyle: cognito.VerificationEmailStyle.CODE,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY, // projeto de estudo: sai junto no cdk destroy
    });

    // O "app client" é a identidade do site perante o Cognito. Ele é público
    // (roda no navegador), então não tem segredo (client secret).
    this.clienteSite = this.userPool.addClient('ClienteSite', {
      authFlows: {
        // SRP: a senha não sai do navegador (ajuste do feedback do Desafio 1).
        // O USER_PASSWORD_AUTH fica ligado só durante a troca: o site no ar
        // ainda o usa, e o cache do CloudFront pode entregar o auth.js antigo
        // por até 24 h. Ele sai no passo seguinte, junto com o login novo.
        userPassword: true,
        userSrp: true,
      },
      generateSecret: false,
      // Sem a tela pronta do Cognito (OAuth): o login é um formulário do site.
      disableOAuth: true,
      // Login errado responde sempre "e-mail ou senha incorretos": não revela
      // se aquele e-mail tem conta na loja.
      preventUserExistenceErrors: true,
      idTokenValidity: cdk.Duration.hours(1),
      accessTokenValidity: cdk.Duration.hours(1),
      refreshTokenValidity: cdk.Duration.days(30), // renova o login sem pedir a senha
    });

    // A catraca: valida a assinatura do token, quem emitiu (este User Pool),
    // para quem foi emitido (este app client) e se ainda não venceu. Sem
    // token válido, o API Gateway responde 401 e a Lambda nem é chamada.
    this.authorizer = new HttpUserPoolAuthorizer('AutorizadorLoja', this.userPool, {
      userPoolClients: [this.clienteSite],
    });

    // Sessão em cookie HttpOnly (backend/sessao). Sem authorizer: quem prova a
    // identidade é o cookie. Sem permissão da AWS: as operações do Cognito
    // usadas (renovar e revogar token) são públicas.
    const funcaoSessao = funcaoNode(this, 'FuncaoSessao', {
      pasta: 'sessao',
      descricao: 'Guarda o login num cookie HttpOnly e renova o ID token (/api/sessao)',
      memoriaMb: 128,
      ambiente: { ID_CLIENTE_COGNITO: this.clienteSite.userPoolClientId },
    });
    const integracaoSessao = new HttpLambdaIntegration('IntegracaoSessao', funcaoSessao);
    props.api.addRoutes({ path: '/api/sessao', methods: [apigwv2.HttpMethod.POST, apigwv2.HttpMethod.DELETE], integration: integracaoSessao });
    props.api.addRoutes({ path: '/api/sessao/renovar', methods: [apigwv2.HttpMethod.POST], integration: integracaoSessao });
  }
}
