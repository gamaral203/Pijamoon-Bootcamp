import * as cdk from 'aws-cdk-lib/core';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { funcaoNode } from './funcao';

/** Onde fica a chave da OpenAI (SecureString no SSM Parameter Store, criada à mão). */
export const PARAMETRO_CHAVE_OPENAI = '/pijamoon/openai-api-key';

/** Buscas por dia na OpenAI, no máximo. Acima disso, busca comum por palavras. */
export const LIMITE_DIARIO_BUSCAS = 500;

export interface ServicoBuscaProps {
  readonly api: apigwv2.HttpApi;
  /** O catálogo, só para ler os produtos (a busca é parte do serviço de catálogo). */
  readonly tabelaProdutos: dynamodb.ITableV2;
}

/**
 * Busca semântica (GET /api/products/search?q=...), com embeddings da OpenAI.
 *
 * A chave da OpenAI fica no SSM Parameter Store como SecureString, criada uma
 * vez à mão pela CLI (o CloudFormation não cria SecureString, e assim a chave
 * nunca passa pelo código nem pelo GitHub). O nível padrão do Parameter Store
 * é grátis. Só a Lambda de busca pode ler o parâmetro.
 *
 * Rota aberta, como o catálogo: a proteção dos créditos é o throttling da API,
 * o cache de perguntas e o limite diário.
 */
export class ServicoBusca extends Construct {
  public readonly tabela: dynamodb.TableV2;

  constructor(escopo: Construct, id: string, props: ServicoBuscaProps) {
    super(escopo, id);

    // Só o contador diário de buscas (PK = CONTADOR#<dia>), que expira por TTL.
    this.tabela = new dynamodb.TableV2(this, 'TabelaBusca', {
      partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      timeToLiveAttribute: 'expiraEm',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const funcao = funcaoNode(this, 'FuncaoBusca', {
      pasta: 'busca',
      descricao: 'Busca semântica no catálogo com embeddings da OpenAI (GET /api/products/search)',
      timeout: cdk.Duration.seconds(10),
      ambiente: {
        TABELA_PRODUTOS: props.tabelaProdutos.tableName,
        TABELA_BUSCA: this.tabela.tableName,
        PARAMETRO_CHAVE: PARAMETRO_CHAVE_OPENAI,
        LIMITE_DIARIO: String(LIMITE_DIARIO_BUSCAS),
      },
    });

    props.tabelaProdutos.grantReadData(funcao);
    this.tabela.grantReadWriteData(funcao);
    // Menor privilégio: ler só este parâmetro. A chave de criptografia é a
    // gerenciada da AWS (aws/ssm), que já permite descriptografar via SSM.
    funcao.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameter'],
        resources: [cdk.Stack.of(this).formatArn({ service: 'ssm', resource: 'parameter', resourceName: PARAMETRO_CHAVE_OPENAI.slice(1) })],
      }),
    );

    props.api.addRoutes({
      path: '/api/products/search',
      methods: [apigwv2.HttpMethod.GET],
      integration: new HttpLambdaIntegration('IntegracaoBusca', funcao),
    });
  }
}
