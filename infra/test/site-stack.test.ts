import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib/core';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { PijamoonStack } from '../lib/pijamoon-stack';
import { hashesDosScriptsInline, LIMITE_DISJUNTOR_BYTES_POR_MINUTO, politicaDeConteudo, SiteStack } from '../lib/site-stack';

// A stack do site recebe a API e o app client do back-end, como no bin/pijamoon.ts.
const app = new cdk.App();
const backend = new PijamoonStack(app, 'TesteBackend');
const propsSite = { api: backend.api, idClienteCognito: backend.idClienteCognito, idUserPool: backend.idUserPool, emailAlertas: 'teste@exemplo.com' };
// Modo bloqueado (cloudfrontLiberado: false): para quando a SCP da academia nega o CloudFront
const stackBloqueada = new SiteStack(app, 'TesteSite', propsSite);
// Modo liberado (o do cdk.json hoje): invalidação, cabeçalhos de segurança e página 404
const stackLiberada = new SiteStack(app, 'TesteSiteLiberado', { ...propsSite, cloudfrontLiberado: true });
const template = Template.fromStack(stackBloqueada);
const liberado = Template.fromStack(stackLiberada);

test('o bucket do site é privado e só aceita HTTPS', () => {
  template.hasResourceProperties('AWS::S3::Bucket', {
    PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
  });
  template.hasResourceProperties('AWS::S3::BucketPolicy', {
    PolicyDocument: {
      Statement: Match.arrayWith([Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } })]),
    },
  });
});

test('o CloudFront lê o bucket com Origin Access Control, a partir da pasta site/', () => {
  template.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
  template.hasResourceProperties('AWS::CloudFront::Distribution', {
    DistributionConfig: Match.objectLike({
      Origins: Match.arrayWith([Match.objectLike({ OriginPath: '/site', S3OriginConfig: Match.anyValue() })]),
    }),
  });
});

test('serve o site com cache e manda /api/* para a API, sem cache e com todos os métodos', () => {
  template.hasResourceProperties('AWS::CloudFront::Distribution', {
    DistributionConfig: Match.objectLike({
      DefaultRootObject: 'index.html',
      DefaultCacheBehavior: Match.objectLike({
        ViewerProtocolPolicy: 'redirect-to-https',
        FunctionAssociations: [Match.objectLike({ EventType: 'viewer-request' })],
      }),
      CacheBehaviors: [
        Match.objectLike({
          PathPattern: '/api/*',
          CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad', // CachingDisabled
        }),
      ],
    }),
  });
  const [distribuicao] = Object.values(template.findResources('AWS::CloudFront::Distribution'));
  const metodosApi = distribuicao.Properties.DistributionConfig.CacheBehaviors[0].AllowedMethods;
  expect(metodosApi).toEqual(expect.arrayContaining(['GET', 'POST', 'PUT'])); // catálogo, checkout e carrinho
});

test('publica o site e o js/config.js com cache curto (5 min) em cada arquivo', () => {
  const [copia] = Object.values(template.findResources('Custom::CDKBucketDeployment'));
  expect(copia.Properties.SourceObjectKeys).toHaveLength(2); // o site e o config.js
  expect(copia.Properties.DestinationBucketKeyPrefix).toBe('site');
  expect(copia.Properties.SystemMetadata['cache-control']).toBe('public, max-age=300');
  const marcadoresConfig = JSON.stringify(copia.Properties.SourceMarkers);
  expect(marcadoresConfig).toMatch(/Fn::ImportValue.*UsuariosLoja/); // o id do User Pool vai no config.js
  const marcadores = JSON.stringify(copia.Properties.SourceMarkers);
  expect(marcadores).toContain('AWS::Region');
  expect(marcadores).toMatch(/Fn::ImportValue.*ClienteSite/);
});

test('o alarme vigia os bytes entregues por minuto no CloudFront e avisa o tópico do disjuntor', () => {
  template.hasResourceProperties('AWS::CloudWatch::Alarm', {
    Namespace: 'AWS/CloudFront',
    MetricName: 'BytesDownloaded',
    // as DUAS dimensões que o CloudFront publica: sem a Region, o alarme fica sem dados
    Dimensions: Match.arrayWith([Match.objectLike({ Name: 'DistributionId' }), { Name: 'Region', Value: 'Global' }]),
    Statistic: 'Sum',
    Period: 60,
    Threshold: LIMITE_DISJUNTOR_BYTES_POR_MINUTO,
    TreatMissingData: 'notBreaching',
    AlarmActions: [Match.objectLike({ Ref: Match.stringLikeRegexp('TopicoDisjuntor') })],
  });
});

test('o tópico do disjuntor avisa a Lambda e o e-mail', () => {
  template.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'lambda' });
  template.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'teste@exemplo.com' });
});

test('a Lambda do disjuntor só pode ler e atualizar esta distribuição', () => {
  const policies = template.findResources('AWS::IAM::Policy', {
    Properties: { PolicyName: Match.stringLikeRegexp('FuncaoDisjuntor') },
  });
  const declaracoes = Object.values(policies).flatMap((p: any) => p.Properties.PolicyDocument.Statement);
  expect(declaracoes.flatMap((d: any) => [d.Action].flat()).sort()).toEqual(['cloudfront:GetDistributionConfig', 'cloudfront:UpdateDistribution']);
  expect(JSON.stringify(declaracoes[0].Resource)).toContain('distribution/');
});

test('nenhum grupo de logs fica para trás no cdk destroy', () => {
  for (const grupo of Object.values(template.findResources('AWS::Logs::LogGroup'))) {
    expect(grupo.DeletionPolicy).toBe('Delete');
    expect(grupo.Properties.RetentionInDays).toBe(7);
  }
});

describe('CloudFront Function: completa endereços de pasta', () => {
  // A função roda na borda (sem módulos); aqui ela é carregada como texto e executada.
  const codigo = fs.readFileSync(path.join(__dirname, '..', 'funcoes', 'indice-de-pasta.js'), 'utf8');
  const handler = new Function(`${codigo}; return handler;`)();
  const uriDe = (uri: string) => handler({ request: { uri } }).uri;

  test.each([
    ['/', '/index.html'],
    ['/pedidos/', '/pedidos/index.html'],
    ['/pedidos', '/pedidos/index.html'],
    ['/produto/index.html', '/produto/index.html'],
    ['/css/style.css', '/css/style.css'],
    ['/img/produtos/CAMISOLA1.jpg', '/img/produtos/CAMISOLA1.jpg'],
  ])('%s → %s', (entrada, saida) => {
    expect(uriDe(entrada)).toBe(saida);
  });
});

describe('CloudFront bloqueado pela SCP (padrão de hoje)', () => {
  test('não lê nenhum atributo da distribuição (a SCP nega até a leitura, e o deploy falharia)', () => {
    const json = JSON.stringify(template.toJSON());
    const [idDistribuicao] = Object.keys(template.findResources('AWS::CloudFront::Distribution'));
    expect(json).not.toContain(`"Fn::GetAtt":["${idDistribuicao}"`);
    expect(template.toJSON().Outputs?.UrlLoja).toBeUndefined();
  });

  test('o deploy não invalida o cache: a invalidação derrubaria o deploy', () => {
    const [copia] = Object.values(template.findResources('Custom::CDKBucketDeployment'));
    expect(copia.Properties.DistributionId).toBeUndefined();
    expect(copia.Properties.DistributionPaths).toBeUndefined();
  });

  test('a distribuição fica como está no ar: sem cabeçalhos novos e sem página de erro', () => {
    template.resourceCountIs('AWS::CloudFront::ResponseHeadersPolicy', 0);
    const [distribuicao] = Object.values(template.findResources('AWS::CloudFront::Distribution'));
    expect(distribuicao.Properties.DistributionConfig.CustomErrorResponses).toBeUndefined();
    expect(distribuicao.Properties.DistributionConfig.DefaultCacheBehavior.ResponseHeadersPolicyId).toBeUndefined();
  });
});

describe('CloudFront liberado', () => {
  test('o deploy volta a invalidar o cache', () => {
    const [copia] = Object.values(liberado.findResources('Custom::CDKBucketDeployment'));
    expect(copia.Properties.DistributionPaths).toEqual(['/*']);
  });

  test('cabeçalhos de segurança no site e na API: HSTS, CSP, nosniff, sem iframe', () => {
    liberado.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: Match.objectLike({
        SecurityHeadersConfig: Match.objectLike({
          StrictTransportSecurity: Match.objectLike({ AccessControlMaxAgeSec: 31536000, IncludeSubdomains: true }),
          ContentTypeOptions: { Override: true },
          FrameOptions: { FrameOption: 'DENY', Override: true },
          ReferrerPolicy: { ReferrerPolicy: 'strict-origin-when-cross-origin', Override: true },
        }),
      }),
    });
    const [politica] = Object.values(liberado.findResources('AWS::CloudFront::ResponseHeadersPolicy'));
    const csp = JSON.stringify(politica.Properties.ResponseHeadersPolicyConfig.SecurityHeadersConfig.ContentSecurityPolicy);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("script-src 'self' 'sha256-");
    const [distribuicao] = Object.values(liberado.findResources('AWS::CloudFront::Distribution'));
    const config = distribuicao.Properties.DistributionConfig;
    expect(config.DefaultCacheBehavior.ResponseHeadersPolicyId).toBeDefined();
    expect(config.CacheBehaviors[0].ResponseHeadersPolicyId).toBeDefined();
  });

  test('endereço inexistente mostra a página 404 da loja (o 403 do S3 vira 404), sem tocar nos 404 da API', () => {
    liberado.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        CustomErrorResponses: [{ ErrorCode: 403, ResponseCode: 404, ResponsePagePath: '/404.html', ErrorCachingMinTTL: 60 }],
      }),
    });
    // Sem LIST: é isso que faz o S3 responder 403 (e não 404) para arquivo
    // que não existe. Se o 404 fosse pego, a API em /api/* perderia o JSON.
    const [politicaBucket] = Object.values(liberado.findResources('AWS::S3::BucketPolicy'));
    const doCloudFront = politicaBucket.Properties.PolicyDocument.Statement.filter((d: any) => d.Principal?.Service === 'cloudfront.amazonaws.com');
    expect(JSON.stringify(doCloudFront)).toContain('s3:GetObject');
    expect(JSON.stringify(doCloudFront)).not.toContain('s3:ListBucket');
    expect(fs.existsSync(path.join(__dirname, '..', '..', 'site', '404.html'))).toBe(true);
  });
});

describe('CSP', () => {
  const hashes = hashesDosScriptsInline(path.join(__dirname, '..', '..', 'site'));

  test('libera por hash só os scripts escritos no HTML, e nenhum "unsafe-inline" em script', () => {
    expect(hashes.length).toBeGreaterThan(0);
    const csp = politicaDeConteudo(hashes, 'us-east-1');
    const scriptSrc = csp.split('; ').find((d) => d.startsWith('script-src'))!;
    expect(scriptSrc).not.toContain('unsafe-inline');
    for (const h of hashes) expect(scriptSrc).toContain(h);
  });

  test('o JSON-LD (dado, não código) não entra na lista de scripts', () => {
    const json = fs.readFileSync(path.join(__dirname, '..', '..', 'site', 'produto', 'pijama-margaridas-da-noite.html'), 'utf-8');
    const [, jsonLd] = json.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)!;
    const { createHash } = require('node:crypto'); // eslint-disable-line @typescript-eslint/no-require-imports
    expect(hashes).not.toContain(`'sha256-${createHash('sha256').update(jsonLd).digest('base64')}'`);
  });

  test('a página só fala com a própria loja e com o Cognito', () => {
    const csp = politicaDeConteudo(hashes, 'us-east-1');
    expect(csp).toContain("connect-src 'self' https://cognito-idp.us-east-1.amazonaws.com");
    expect(csp.length).toBeLessThan(1783); // limite do CloudFront para a CSP
  });

  test('a página "Como fiz" pode mostrar o diagrama do GitHub e o vídeo do YouTube', () => {
    const csp = politicaDeConteudo(hashes, 'us-east-1');
    const comoFiz = fs.readFileSync(path.join(__dirname, '..', '..', 'site', 'como-fiz', 'index.html'), 'utf-8');
    expect(comoFiz).toContain('src="https://raw.githubusercontent.com/');
    expect(comoFiz).toContain('src="https://www.youtube.com/embed/');
    expect(csp).toContain("img-src 'self' data: https://raw.githubusercontent.com");
    expect(csp).toContain('frame-src https://www.youtube.com');
  });
});
