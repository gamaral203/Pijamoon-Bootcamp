import * as cdk from 'aws-cdk-lib/core';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { funcaoNode } from './funcao';
import { MODELO_CHAT, MODELO_EMBEDDING } from './servico-assistente';

/** Quem escolhe os produtos na busca: o Nova Pro, o mesmo modelo da consultora. */
export const MODELO_SELECAO = MODELO_CHAT;

/**
 * Buscas NOVAS por dia no Bedrock, no máximo (repetidas vêm do cache). Cada uma
 * custa ~US$ 0,0016 (Nova Pro lendo o catálogo + o vetor da pergunta): no pior
 * caso, 200 por dia dão ~US$ 10 por mês, dentro do Budget de US$ 20. Acima do
 * limite, busca comum por palavras.
 */
export const LIMITE_DIARIO_BUSCAS = 200;

export interface ServicoBuscaProps {
  readonly api: apigwv2.HttpApi;
  /** O catálogo, só para ler os produtos (a busca é parte do serviço de catálogo). */
  readonly tabelaProdutos: dynamodb.ITableV2;
}

/**
 * Busca semântica (GET /api/products/search?q=...) no Bedrock: o Nova Pro lê
 * as fichas e escolhe os produtos; os embeddings do Titan v2 (o mesmo modelo
 * da Knowledge Base da consultora) são o plano B se o Nova falhar.
 *
 * Sem chave para guardar: a Lambda chama o Bedrock com a própria permissão
 * (IAM), na mesma região, e só pode usar esses dois modelos.
 *
 * Rota aberta, como o catálogo: a proteção do custo é o throttling da API,
 * o cache de perguntas e o limite diário.
 */
export class ServicoBusca extends Construct {
  public readonly tabela: dynamodb.TableV2;

  constructor(escopo: Construct, id: string, props: ServicoBuscaProps) {
    super(escopo, id);

    // Contador diário (PK = CONTADOR#<dia>, expira por TTL) e o cache de
    // vetores dos produtos e das perguntas.
    this.tabela = new dynamodb.TableV2(this, 'TabelaBusca', {
      partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      timeToLiveAttribute: 'expiraEm',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const funcao = funcaoNode(this, 'FuncaoBusca', {
      pasta: 'busca',
      descricao: 'Busca semântica no catálogo com Nova Pro e embeddings do Titan v2 (GET /api/products/search)',
      timeout: cdk.Duration.seconds(10),
      // mais memória = mais CPU: a Lambda acorda mais rápido na primeira busca
      memoriaMb: 512,
      ambiente: {
        TABELA_PRODUTOS: props.tabelaProdutos.tableName,
        TABELA_BUSCA: this.tabela.tableName,
        MODELO_EMBEDDING,
        MODELO_SELECAO,
        LIMITE_DIARIO: String(LIMITE_DIARIO_BUSCAS),
      },
    });

    props.tabelaProdutos.grantReadData(funcao);
    this.tabela.grantReadWriteData(funcao);
    // Menor privilégio: só o Titan v2 (vetores) e o Nova Pro (escolha). O
    // Converse do SDK usa a mesma permissão bedrock:InvokeModel.
    const regiao = cdk.Stack.of(this).region;
    funcao.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel'],
        resources: [MODELO_EMBEDDING, MODELO_SELECAO].map((m) => `arn:aws:bedrock:${regiao}::foundation-model/${m}`),
      }),
    );

    props.api.addRoutes({
      path: '/api/products/search',
      methods: [apigwv2.HttpMethod.GET],
      integration: new HttpLambdaIntegration('IntegracaoBusca', funcao),
    });
  }
}
