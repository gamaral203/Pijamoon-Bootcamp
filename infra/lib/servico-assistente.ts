import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import * as cdk from 'aws-cdk-lib/core';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as bedrock from 'aws-cdk-lib/aws-bedrock';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as s3vectors from 'aws-cdk-lib/aws-s3vectors';
import * as cr from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';
import { funcaoNode } from './funcao';

const RAIZ = path.join(__dirname, '..', '..');

/** Endereço público da loja: vai nos links dos produtos que o assistente cita. */
export const URL_LOJA = 'https://dd63n35ax2yh8.cloudfront.net';

/** Modelo que transforma texto em vetor (Knowledge Base): Titan v2, 1024 dimensões. */
export const MODELO_EMBEDDING = 'amazon.titan-embed-text-v2:0';
export const DIMENSOES = 1024;

/** Modelo que conversa com o cliente. (O Claude no Bedrock exige um formulário que a conta da academia não tem.) */
export const MODELO_CHAT = 'amazon.nova-pro-v1:0';

/** Conversas por dia com o Bedrock, no máximo. Acima disso, o assistente avisa que volta amanhã. */
export const LIMITE_DIARIO_ASSISTENTE = 300;

interface Produto {
  id: string;
  nome: string;
  categoria: string;
  preco: number;
  descricao: string;
  indicadoPara?: string;
  tamanhos: string[];
  atributos?: Record<string, string | undefined>;
}

const NOMES_DOS_ATRIBUTOS: Record<string, string> = {
  pecas: 'Peças',
  cor: 'Cor',
  estampa: 'Estampa',
  manga: 'Manga',
  comprimento: 'Comprimento',
  detalhes: 'Detalhes',
  usoIndicado: 'Uso indicado',
};

const preco = (valor: number) => `R$ ${valor.toFixed(2).replace('.', ',')}`;

/**
 * Os climas que o catálogo usa no "indicado para", com as palavras que os
 * clientes usam para pedir cada um. Sem isso, "quero um pijama fresquinho"
 * trazia da base o Laço de Lua (meia-estação), que só tem short e manga
 * curta em comum com os pijamas de calor (visto na avaliação da consultora).
 */
export const CLIMAS = [
  { chave: 'calor', arquivo: 'calor', titulo: 'Para calor', palavras: 'calor, verão, noites quentes, fresquinho, leve' },
  { chave: 'frio', arquivo: 'frio', titulo: 'Para frio', palavras: 'frio, inverno, noites frias, quentinho' },
  { chave: 'meia', arquivo: 'meia-estacao', titulo: 'Para meia-estação', palavras: 'meia-estação: nem calor forte nem frio' },
] as const;

/** Os climas de um produto, lidos do "indicado para" do catálogo. */
export function climasDoProduto(p: Pick<Produto, 'indicadoPara'>): (typeof CLIMAS)[number]['chave'][] {
  const texto = (p.indicadoPara ?? '').toLowerCase();
  const climas: (typeof CLIMAS)[number]['chave'][] = [];
  if (/calor|verão|noites quentes/.test(texto)) climas.push('calor');
  if (/frio|inverno|noites frias/.test(texto)) climas.push('frio');
  if (/meia-estação/.test(texto)) climas.push('meia');
  return climas;
}

/** "Clima: calor (verão, noites quentes, fresquinho, leve)", ou nada se o catálogo não diz. */
function linhaDoClima(p: Produto): string[] {
  const climas = climasDoProduto(p);
  if (climas.length === 0) return [];
  const partes = climas.map((c) => {
    const clima = CLIMAS.find((x) => x.chave === c)!;
    return c === 'meia' ? clima.palavras : `${c} (${clima.palavras.split(', ').slice(1).join(', ')})`;
  });
  return [`- Clima: ${partes.join('; ')}`];
}

/**
 * Um documento por produto, em Markdown, para a Knowledge Base. Gerado a cada
 * deploy a partir do produtos.json: o catálogo do assistente nunca fica
 * diferente do catálogo da loja.
 */
export function documentoDoProduto(p: Produto): string {
  const atributos = Object.entries(p.atributos ?? {})
    .filter(([chave, valor]) => NOMES_DOS_ATRIBUTOS[chave] && valor)
    .map(([chave, valor]) => `- ${NOMES_DOS_ATRIBUTOS[chave]}: ${valor}`);
  return [
    `# ${p.nome}`,
    '',
    `Produto do catálogo da Pijamoon.`,
    '',
    `- Categoria: ${p.categoria}`,
    `- Preço: ${preco(p.preco)}`,
    `- Tamanhos: ${p.tamanhos.join(', ')}`,
    `- Link: ${URL_LOJA}/produto/${p.id}.html`,
    ...linhaDoClima(p),
    ...atributos,
    '',
    `Descrição: ${p.descricao}`,
    '',
    ...(p.indicadoPara ? [`Combina com: ${p.indicadoPara}.`, ''] : []),
  ].join('\n');
}

/**
 * Um documento por clima, com os pijamas do catálogo indicados para ele
 * (gerado do "indicado para"). Perguntas como "quero um pijama fresquinho"
 * encontram a lista certa direto, em vez de depender de um produto
 * "parecido" com a pergunta. Um documento por clima para cada um caber
 * inteiro num trecho da base (até 300 tokens).
 */
export function documentosPorClima(produtos: Produto[]): Record<string, string> {
  const documentos: Record<string, string> = {};
  for (const clima of CLIMAS) {
    const doClima = produtos.filter((p) => climasDoProduto(p).includes(clima.chave));
    if (doClima.length === 0) continue;
    // fora de catalogo/, que é só de produtos: a consultora devolve cada
    // trecho de catalogo/<id>.md como fonte "produto" (QA de 23/12/2026)
    documentos[`colecoes/clima-${clima.arquivo}.md`] = [
      `# Pijamas da Pijamoon ${clima.titulo.toLowerCase()} (${clima.palavras})`,
      '',
      ...doClima.map((p) => `- ${p.nome} (${preco(p.preco)}): ${URL_LOJA}/produto/${p.id}.html`),
      '',
    ].join('\n');
  }
  return documentos;
}

export interface ServicoAssistenteProps {
  readonly api: apigwv2.HttpApi;
}

/**
 * Assistente de compras com RAG (POST /api/assistente).
 *
 *   documentos (S3) ──ingestão──▶ Knowledge Base ──vetores (Titan v2)──▶ S3 Vectors
 *   cliente ─▶ Lambda ─▶ Retrieve (trechos parecidos) ─▶ Nova Pro (prompt + trechos) ─▶ resposta
 *
 * - Documentos: o catálogo (um arquivo por produto, gerado do produtos.json) e
 *   as políticas da loja (infra/conhecimento/politicas.md, fictícias).
 * - Vetores no S3 Vectors: centavos por mês, contra centenas de dólares de um
 *   OpenSearch Serverless.
 * - A ingestão roda sozinha no deploy quando algum documento muda.
 * - Rota aberta (como o catálogo e a busca): a proteção de custo é o
 *   throttling da API e o limite diário de conversas.
 */
export class ServicoAssistente extends Construct {
  public readonly idBaseDeConhecimento: string;

  constructor(escopo: Construct, id: string, props: ServicoAssistenteProps) {
    super(escopo, id);
    const pilha = cdk.Stack.of(this);

    /* ------------------------------------------------------------------
     * Documentos
     * ------------------------------------------------------------------ */
    const bucketDocumentos = new s3.Bucket(this, 'Documentos', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const produtos: Produto[] = JSON.parse(fs.readFileSync(path.join(RAIZ, 'infra', 'dados', 'produtos.json'), 'utf-8'));
    const politicas = fs.readFileSync(path.join(RAIZ, 'infra', 'conhecimento', 'politicas.md'), 'utf-8');
    const documentos: Record<string, string> = {
      'politicas.md': politicas,
      ...documentosPorClima(produtos),
      ...Object.fromEntries(produtos.map((p) => [`catalogo/${p.id}.md`, documentoDoProduto(p)])),
    };

    const copiaDocumentos = new s3deploy.BucketDeployment(this, 'CopiaDocumentos', {
      destinationBucket: bucketDocumentos,
      sources: Object.entries(documentos).map(([nome, texto]) => s3deploy.Source.data(nome, texto)),
      prune: true, // produto que saiu do catálogo sai da base também
      memoryLimit: 256,
    });

    /* ------------------------------------------------------------------
     * Vetores (S3 Vectors)
     * ------------------------------------------------------------------ */
    const bucketVetores = new s3vectors.CfnVectorBucket(this, 'BucketVetores', {});
    const indice = new s3vectors.CfnIndex(this, 'IndiceVetores', {
      vectorBucketArn: bucketVetores.attrVectorBucketArn,
      dataType: 'float32',
      dimension: DIMENSOES,
      distanceMetric: 'cosine',
      // O texto do trecho e os metadados da Knowledge Base passam do limite de
      // metadados "filtráveis": ficam como não filtráveis.
      metadataConfiguration: { nonFilterableMetadataKeys: ['AMAZON_BEDROCK_TEXT', 'AMAZON_BEDROCK_METADATA'] },
    });

    /* ------------------------------------------------------------------
     * Knowledge Base
     * ------------------------------------------------------------------ */
    const arnEmbedding = pilha.formatArn({ service: 'bedrock', account: '', resource: 'foundation-model', resourceName: MODELO_EMBEDDING });

    // Papel que a Knowledge Base assume: ler os documentos, gerar vetores e
    // gravá-los no índice. Nada além disso.
    const papelBase = new iam.Role(this, 'PapelBaseDeConhecimento', {
      assumedBy: new iam.ServicePrincipal('bedrock.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': pilha.account } },
      }),
    });
    papelBase.addToPolicy(new iam.PolicyStatement({ actions: ['bedrock:InvokeModel'], resources: [arnEmbedding] }));
    bucketDocumentos.grantRead(papelBase);
    papelBase.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3vectors:PutVectors', 's3vectors:GetVectors', 's3vectors:DeleteVectors', 's3vectors:QueryVectors', 's3vectors:GetIndex'],
        resources: [indice.attrIndexArn],
      }),
    );

    const base = new bedrock.CfnKnowledgeBase(this, 'BaseDeConhecimento', {
      name: `${pilha.stackName}-assistente`,
      description: 'Catálogo e políticas da Pijamoon, para o assistente de compras',
      roleArn: papelBase.roleArn,
      knowledgeBaseConfiguration: {
        type: 'VECTOR',
        vectorKnowledgeBaseConfiguration: {
          embeddingModelArn: arnEmbedding,
          embeddingModelConfiguration: {
            bedrockEmbeddingModelConfiguration: { dimensions: DIMENSOES, embeddingDataType: 'FLOAT32' },
          },
        },
      },
      storageConfiguration: {
        type: 'S3_VECTORS',
        s3VectorsConfiguration: { indexArn: indice.attrIndexArn, vectorBucketArn: bucketVetores.attrVectorBucketArn },
      },
    });
    // a política do papel precisa existir antes de a base tentar usá-lo
    base.node.addDependency(papelBase);
    this.idBaseDeConhecimento = base.attrKnowledgeBaseId;

    const fonte = new bedrock.CfnDataSource(this, 'FonteDocumentos', {
      knowledgeBaseId: base.attrKnowledgeBaseId,
      name: 'documentos-da-loja',
      dataDeletionPolicy: 'DELETE',
      dataSourceConfiguration: { type: 'S3', s3Configuration: { bucketArn: bucketDocumentos.bucketArn } },
      // Cada produto cabe num trecho só; as políticas viram alguns trechos,
      // com sobreposição para uma regra não ser cortada no meio.
      vectorIngestionConfiguration: {
        chunkingConfiguration: {
          chunkingStrategy: 'FIXED_SIZE',
          fixedSizeChunkingConfiguration: { maxTokens: 300, overlapPercentage: 20 },
        },
      },
    });

    // Ingestão: lê os documentos e grava os vetores. Roda de novo só quando
    // algum documento muda (o id do recurso é o hash dos documentos).
    const hashDocumentos = createHash('sha256').update(JSON.stringify(documentos)).digest('hex').slice(0, 12);
    const ingestao = new cr.AwsCustomResource(this, 'Ingestao', {
      onCreate: {
        service: 'bedrock-agent',
        action: 'StartIngestionJob',
        parameters: { knowledgeBaseId: base.attrKnowledgeBaseId, dataSourceId: fonte.attrDataSourceId },
        physicalResourceId: cr.PhysicalResourceId.of(`ingestao-${hashDocumentos}`),
      },
      onUpdate: {
        service: 'bedrock-agent',
        action: 'StartIngestionJob',
        parameters: { knowledgeBaseId: base.attrKnowledgeBaseId, dataSourceId: fonte.attrDataSourceId },
        physicalResourceId: cr.PhysicalResourceId.of(`ingestao-${hashDocumentos}`),
      },
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({ actions: ['bedrock:StartIngestionJob'], resources: [base.attrKnowledgeBaseArn] }),
      ]),
      installLatestAwsSdk: false,
    });
    ingestao.node.addDependency(copiaDocumentos);

    /* ------------------------------------------------------------------
     * Lambda do assistente
     * ------------------------------------------------------------------ */
    // Só o contador diário de conversas (PK = CONTADOR#<dia>), que expira por TTL.
    const tabela = new dynamodb.TableV2(this, 'TabelaAssistente', {
      partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      timeToLiveAttribute: 'expiraEm',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const funcao = funcaoNode(this, 'FuncaoAssistente', {
      pasta: 'assistente',
      descricao: 'Assistente de compras com RAG: Knowledge Base + Nova Pro (POST /api/assistente)',
      timeout: cdk.Duration.seconds(30),
      ambiente: {
        ID_BASE: base.attrKnowledgeBaseId,
        MODELO_CHAT,
        TABELA_ASSISTENTE: tabela.tableName,
        LIMITE_DIARIO: String(LIMITE_DIARIO_ASSISTENTE),
        URL_LOJA,
      },
    });
    tabela.grantReadWriteData(funcao);
    funcao.addToRolePolicy(new iam.PolicyStatement({ actions: ['bedrock:Retrieve'], resources: [base.attrKnowledgeBaseArn] }));
    funcao.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel'],
        resources: [pilha.formatArn({ service: 'bedrock', account: '', resource: 'foundation-model', resourceName: MODELO_CHAT })],
      }),
    );

    props.api.addRoutes({
      path: '/api/assistente',
      methods: [apigwv2.HttpMethod.POST],
      integration: new HttpLambdaIntegration('IntegracaoAssistente', funcao),
    });

    new cdk.CfnOutput(pilha, 'IdBaseDeConhecimento', { value: base.attrKnowledgeBaseId });
  }
}
