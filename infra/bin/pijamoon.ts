#!/usr/bin/env node
/**
 * Ponto de partida do CDK: aqui nasce o App e as stacks que ele contém.
 * É o equivalente à classe com o main() num projeto Spring Boot.
 *
 * O cdk.json manda o CDK rodar este arquivo. Cada `new ...Stack(app, ...)`
 * vira uma stack do CloudFormation na conta.
 */
import * as cdk from 'aws-cdk-lib/core';
import { PijamoonStack } from '../lib/pijamoon-stack';
import { SiteStack } from '../lib/site-stack';
import { CustosStack } from '../lib/custos-stack';
import { aplicarTagsDeCusto } from '../lib/regras';
import { CiCdStack } from '../lib/cicd-stack';

const app = new cdk.App();

const env = {
  // A conta vem das credenciais da CLI (--profile): as mesmas stacks sobem na
  // conta pessoal ou na conta do desafio sem mudar o código.
  account: process.env.CDK_DEFAULT_ACCOUNT,
  // A região fica fixa de propósito: a CLI local usa eu-west-1 como padrão.
  region: 'us-east-1',
};

// Tags de custo em todos os recursos de todas as stacks (ver lib/regras.ts).
aplicarTagsDeCusto(app);

// O e-mail dos alertas não fica no código (o repositório é público): ele
// vem no comando, com -c emailAlertas=voce@exemplo.com.
const emailAlertas: string | undefined = app.node.tryGetContext('emailAlertas');

// Back-end: catálogo (tabela, Lambda e API). Sobe em qualquer conta.
const backend = new PijamoonStack(app, 'PijamoonStack', {
  env,
  emailAlertas,
  description: 'Pijamoon: back-end serverless orientado a eventos (Desafio 1)',
});

// Hospedagem do site com CloudFront + S3 privado (OAC),
// com o disjuntor que tira o site do ar se o tráfego disparar.
new SiteStack(app, 'PijamoonSite', {
  env,
  api: backend.api,
  idClienteCognito: backend.idClienteCognito,
  idUserPool: backend.idUserPool,
  emailAlertas,
  // false enquanto a SCP da academia bloquear o CloudFront (ver lib/site-stack.ts)
  cloudfrontLiberado: String(app.node.tryGetContext("cloudfrontLiberado")) === "true",
  description: 'Pijamoon: hospedagem do site no CloudFront + S3, com disjuntor de tráfego',
});

// Alerta de custo. Sem o e-mail, a stack simplesmente não é criada.
if (emailAlertas) {
  new CustosStack(app, 'PijamoonCustos', {
    env,
    emailAlertas,
    limiteMensalUsd: 20,
    description: 'Pijamoon: alerta de custo no AWS Budgets (teto de US$ 20/mês)',
  });
}

// Deploy pelo GitHub Actions (OIDC). Implantada uma vez, à mão: é ela que dá
// ao GitHub o direito de implantar as outras stacks.
new CiCdStack(app, 'PijamoonCiCd', {
  env,
  description: 'Pijamoon: role de deploy do GitHub Actions via OIDC',
});
