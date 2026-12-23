import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib/core';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { funcaoNode } from './funcao';
import { apagarLogsNoDestroy } from './regras';

const RAIZ = path.join(__dirname, '..', '..');

/** Pasta do bucket onde fica o site (o CloudFront lê a partir dela). */
const PREFIXO = 'site';

/**
 * Disjuntor: se o site entregar mais do que isto num minuto, ele sai do ar.
 * 100 MB por minuto são ~80 downloads completos do site (1,2 MB) por minuto,
 * coisa que gente navegando não alcança.
 */
export const LIMITE_DISJUNTOR_BYTES_POR_MINUTO = 100 * 1024 * 1024;

/** Arquivos de site/ que não vão para o ar: código-fonte, testes e configuração. */
const FORA_DO_SITE = ['ts', 'testes', 'node_modules', 'dist', 'package.json', 'package-lock.json', 'tsconfig.json', 'playwright.config.*', 'scripts', 'test-results', 'playwright-report', '*.map'];

/**
 * Por quanto tempo o navegador e o CloudFront podem reaproveitar um arquivo
 * do site sem buscar de novo. Curto de propósito: assim uma versão nova
 * aparece em poucos minutos mesmo sem invalidar o cache (ver cloudfrontLiberado).
 */
export const CACHE_DOS_ARQUIVOS = cdk.Duration.minutes(5);

/**
 * Os scripts escritos direto no HTML (<script> sem src), com o hash que a
 * CSP usa para liberar exatamente eles e nenhum outro. Lidos dos arquivos
 * que vão para o ar: mudou um script, muda o hash no próximo deploy.
 */
export function hashesDosScriptsInline(pasta: string): string[] {
  const hashes = new Set<string>();
  const visitar = (dir: string) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const caminho = path.join(dir, item.name);
      if (item.isDirectory()) {
        if (!['ts', 'testes', 'node_modules', 'js'].includes(item.name)) visitar(caminho);
      } else if (item.name.endsWith('.html')) {
        for (const [, codigo] of fs.readFileSync(caminho, 'utf-8').matchAll(/<script>([\s\S]*?)<\/script>/g)) {
          hashes.add(`'sha256-${createHash('sha256').update(codigo).digest('base64')}'`);
        }
      }
    }
  };
  visitar(pasta);
  return [...hashes].sort();
}

/**
 * Content Security Policy: a lista do que a página pode carregar e de onde.
 * Se um dia entrar um script malicioso (XSS), o navegador recusa rodar o que
 * não está aqui, e ele também não consegue mandar dados para fora (connect-src).
 */
export function politicaDeConteudo(hashes: string[], regiao: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' ${hashes.join(' ')}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com',
    // o diagrama da página "Como fiz" vem do repositório no GitHub
    "img-src 'self' data: https://raw.githubusercontent.com",
    // o vídeo da página "Como fiz" é um iframe do YouTube
    'frame-src https://www.youtube.com https://www.youtube-nocookie.com',
    `connect-src 'self' https://cognito-idp.${regiao}.amazonaws.com`,
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');
}

export interface SiteStackProps extends cdk.StackProps {
  /** A API do back-end (PijamoonStack), para encaminhar /api/*. */
  readonly api: apigwv2.IHttpApi;
  /** O id do app client do Cognito, que vai para o js/config.js do site. */
  readonly idClienteCognito: string;
  /** O id do User Pool (o login com SRP precisa dele), também no js/config.js. */
  readonly idUserPool: string;
  /** Opcional: também avisa este e-mail quando o disjuntor desarmar. */
  readonly emailAlertas?: string;
  /**
   * A academia bloqueou de novo o CloudFront na conta (SCP, desde 14/12/2026):
   * nem ler a distribuição é permitido. Com `false`, o deploy não encosta na
   * distribuição: não invalida o cache e deixa para depois os cabeçalhos de
   * segurança e a página 404. Com `true` (quando liberarem), tudo entra.
   * Vem do cdk.json (contexto "cloudfrontLiberado").
   */
  readonly cloudfrontLiberado?: boolean;
}

/**
 * A hospedagem do site com CloudFront + S3 privado.
 *
 *   navegador ──▶ CloudFront ─┬─ /api/*  → API Gateway (sem cache)
 *                             └─ o resto → S3 privado (via OAC, com cache)
 *
 * O CloudFront tem uma franquia gratuita permanente de 1 TB por mês de
 * tráfego: no uso da loja, a entrega do site fica de graça. Ainda assim, a
 * stack mantém o disjuntor, que desliga a distribuição se o tráfego disparar.
 */
export class SiteStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: SiteStackProps) {
    super(scope, id, props);
    const liberado = props.cloudfrontLiberado ?? false;

    /* ------------------------------------------------------------------
     * Bucket privado + CloudFront
     * ------------------------------------------------------------------ */

    // Ninguém acessa o bucket direto: só o CloudFront, via Origin Access Control.
    const bucketSite = new s3.Bucket(this, 'BucketSite', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY, // projeto de estudo
      autoDeleteObjects: true,
    });

    // O endereço da API sem o "https://", que é o que o CloudFront espera.
    const dominioApi = `${props.api.apiId}.execute-api.${this.region}.${this.urlSuffix}`;

    // Completa endereços de pasta (/pedidos/ → /pedidos/index.html) na borda.
    const indiceDePasta = new cloudfront.Function(this, 'FuncaoIndiceDePasta', {
      comment: 'Completa /pasta/ para /pasta/index.html (o S3 privado não faz isso)',
      code: cloudfront.FunctionCode.fromFile({ filePath: path.join(__dirname, '..', 'funcoes', 'indice-de-pasta.js') }),
      runtime: cloudfront.FunctionRuntime.JS_2_0,
    });

    // Cabeçalhos de segurança em toda resposta (site e API). Só entram com o
    // CloudFront liberado: é uma mudança na distribuição.
    const cabecalhosDeSeguranca = liberado
      ? new cloudfront.ResponseHeadersPolicy(this, 'CabecalhosDeSeguranca', {
          comment: 'Pijamoon: HSTS, CSP, nosniff, sem iframe e referrer contido',
          securityHeadersBehavior: {
            // só HTTPS por 1 ano, inclusive na próxima visita
            strictTransportSecurity: { accessControlMaxAge: cdk.Duration.days(365), includeSubdomains: true, override: true },
            contentSecurityPolicy: {
              contentSecurityPolicy: politicaDeConteudo(hashesDosScriptsInline(path.join(RAIZ, 'site')), this.region),
              override: true,
            },
            contentTypeOptions: { override: true }, // nosniff: o navegador não "adivinha" o tipo do arquivo
            frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true }, // ninguém abre a loja num iframe
            referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN, override: true },
          },
        })
      : undefined;

    const distribuicao = new cloudfront.Distribution(this, 'DistribuicaoSite', {
      comment: 'Pijamoon: site e API',
      defaultRootObject: 'index.html',
      // Todas as regiões da borda (padrão), inclusive São Paulo: os clientes
      // estão no Brasil. A franquia gratuita de 1 TB vale para qualquer classe;
      // a classe só muda o preço do que passar dela.
      priceClass: cloudfront.PriceClass.PRICE_CLASS_ALL,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(bucketSite, {
          originPath: `/${PREFIXO}`,
          // Só leitura (sem LIST): arquivo que não existe vira 403 no S3, e a
          // regra de erro abaixo transforma em 404 com a página da loja.
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        functionAssociations: [{ function: indiceDePasta, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
        responseHeadersPolicy: cabecalhosDeSeguranca,
      },
      // Endereço que não existe: a página 404 da loja, em vez do XML do S3.
      // A regra de erro vale para a distribuição toda (inclusive /api/*), por
      // isso ela pega o 403 e não o 404: sem LIST, o S3 responde 403 para
      // arquivo que não existe, e o CloudFront troca por 404 + página da loja.
      // Os 404 da API (rota inexistente, pedido ainda processando) passam
      // intactos, em JSON. A API só responde 403 na /api/sessao sem o
      // cabeçalho obrigatório, o que o site nunca faz.
      errorResponses: liberado
        ? [{ httpStatus: 403, responseHttpStatus: 404, responsePagePath: '/404.html', ttl: cdk.Duration.minutes(1) }]
        : undefined,
      additionalBehaviors: {
        // /api/*: vai para o API Gateway, sem cache na borda (o catálogo tem
        // o próprio cache, e pedidos/carrinho precisam vir sempre atualizados).
        '/api/*': {
          origin: new origins.HttpOrigin(dominioApi, { protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY }),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          // Repassa query string, headers (inclusive o Authorization do login)
          // e corpo, menos o Host: o API Gateway precisa receber o próprio domínio.
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL, // checkout (POST) e carrinho (PUT)
          responseHeadersPolicy: cabecalhosDeSeguranca,
        },
      },
    });

    /* ------------------------------------------------------------------
     * Publicação: site/ + js/config.js → bucket → limpa o cache
     * ------------------------------------------------------------------ */

    // O site precisa estar compilado (site/js/ é gerado pelo tsc e não vai pro Git).
    const pastaSite = path.join(RAIZ, 'site');
    if (!fs.existsSync(path.join(pastaSite, 'js', 'shared.js'))) {
      throw new Error('site/js/ não existe: rode "npm run build" dentro de site/ antes do deploy.');
    }

    // js/config.js: as configurações que mudam a cada conta e a cada deploy
    // (região e app client do Cognito), geradas na publicação. Nada aqui é
    // segredo: o app client de um site é público por natureza.
    const conteudoConfig = `window.PIJAMOON_CONFIG = ${JSON.stringify({
      regiao: this.region,
      idClienteCognito: props.idClienteCognito,
      idUserPool: props.idUserPool,
    })};\n`;

    new s3deploy.BucketDeployment(this, 'CopiaSite', {
      sources: [
        s3deploy.Source.asset(pastaSite, { exclude: FORA_DO_SITE }),
        s3deploy.Source.data('js/config.js', conteudoConfig),
      ],
      destinationBucket: bucketSite,
      destinationKeyPrefix: PREFIXO,
      // Cada arquivo diz por quanto tempo pode ficar em cache (5 minutos):
      // uma versão nova chega aos clientes sozinha, mesmo sem invalidação.
      cacheControl: [s3deploy.CacheControl.setPublic(), s3deploy.CacheControl.maxAge(CACHE_DOS_ARQUIVOS)],
      // Com o CloudFront liberado, ainda limpa o cache na hora do deploy.
      // Bloqueado (SCP da academia), a invalidação derrubaria o deploy.
      ...(liberado ? { distribution: distribuicao, distributionPaths: ['/*'] } : {}),
      memoryLimit: 512,
    });

    /* ------------------------------------------------------------------
     * Disjuntor: alarme de tráfego → SNS → Lambda que desliga a distribuição
     * ------------------------------------------------------------------ */

    // Bytes entregues por minuto (métrica padrão e gratuita do CloudFront,
    // publicada em us-east-1, a mesma região desta stack). O CloudFront publica
    // com DUAS dimensões, DistributionId e Region=Global; o atalho
    // metricBytesDownloaded() do CDK só usa a primeira, e o alarme ficaria sem
    // dados (o disjuntor nunca dispararia). Por isso a métrica é montada à mão.
    const bytesEntregues = new cloudwatch.Metric({
      namespace: 'AWS/CloudFront',
      metricName: 'BytesDownloaded',
      dimensionsMap: { DistributionId: distribuicao.distributionId, Region: 'Global' },
      statistic: cloudwatch.Stats.SUM,
      period: cdk.Duration.minutes(1),
    });
    const alarmeTrafego = new cloudwatch.Alarm(this, 'AlarmeTrafegoSite', {
      alarmDescription: 'O site entregou tráfego demais em 1 minuto: o disjuntor desliga a distribuição.',
      metric: bytesEntregues,
      threshold: LIMITE_DISJUNTOR_BYTES_POR_MINUTO,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING, // sem visitas não é alarme
    });

    // O alarme publica num tópico, e o tópico avisa a Lambda e, se houver, o e-mail.
    const topicoDisjuntor = new sns.Topic(this, 'TopicoDisjuntor', { displayName: 'Pijamoon: disjuntor do site' });
    alarmeTrafego.addAlarmAction(new cwActions.SnsAction(topicoDisjuntor));

    const funcaoDisjuntor = funcaoNode(this, 'FuncaoDisjuntor', {
      pasta: 'disjuntor',
      descricao: 'Desliga a distribuição do CloudFront quando o tráfego dispara (e religa à mão)',
      memoriaMb: 128,
      timeout: cdk.Duration.seconds(20),
      ambiente: { ID_DISTRIBUICAO: distribuicao.distributionId },
    });
    // Menor privilégio: ler e atualizar só esta distribuição.
    funcaoDisjuntor.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cloudfront:GetDistributionConfig', 'cloudfront:UpdateDistribution'],
        resources: [distribuicao.distributionArn],
      }),
    );
    topicoDisjuntor.addSubscription(new subs.LambdaSubscription(funcaoDisjuntor));
    if (props.emailAlertas) {
      topicoDisjuntor.addSubscription(new subs.EmailSubscription(props.emailAlertas));
    }

    apagarLogsNoDestroy(this);

    /* ------------------------------------------------------------------
     * Saídas
     * ------------------------------------------------------------------ */
    // O endereço (DomainName) é um atributo que o CloudFormation precisa LER da
    // distribuição a cada deploy, e a SCP da academia nega até a leitura. Com o
    // CloudFront bloqueado, a saída sai do template (o endereço está no README).
    if (liberado) {
      new cdk.CfnOutput(this, 'UrlLoja', { value: `https://${distribuicao.distributionDomainName}` });
    }
    new cdk.CfnOutput(this, 'IdDistribuicao', { value: distribuicao.distributionId });
    new cdk.CfnOutput(this, 'NomeFuncaoDisjuntor', { value: funcaoDisjuntor.functionName });
  }
}
