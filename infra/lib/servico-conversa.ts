import * as cdk from 'aws-cdk-lib/core';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { Construct } from 'constructs';
import { funcaoNode } from './funcao';

export interface ServicoConversaProps {
  readonly api: apigwv2.HttpApi;
  readonly authorizer: apigwv2.IHttpRouteAuthorizer;
}

/**
 * Conversa com a consultora, salva por conta (como o carrinho salvo):
 *
 *   GET /api/assistente/conversa  → lê a conversa do dono do token
 *   PUT /api/assistente/conversa  → troca a conversa inteira (o site manda a lista)
 *
 * Assim, cada conta vê só a própria conversa, em qualquer aparelho, e nada
 * fica no navegador depois de sair. Visitante continua só com a aba do
 * navegador (some ao fechar). Tabela própria, com TTL de 30 dias.
 */
export class ServicoConversa extends Construct {
  public readonly tabela: dynamodb.TableV2;

  constructor(escopo: Construct, id: string, props: ServicoConversaProps) {
    super(escopo, id);

    // PK = CLIENTE#<sub do Cognito>, SK = CONVERSA → uma conversa por cliente
    this.tabela = new dynamodb.TableV2(this, 'TabelaConversas', {
      partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      timeToLiveAttribute: 'expiraEm', // conversa parada some em 30 dias
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const funcao = funcaoNode(this, 'FuncaoConversa', {
      pasta: 'conversa',
      descricao: 'Lê e grava a conversa do cliente logado com a consultora (GET e PUT /api/assistente/conversa)',
      ambiente: { TABELA_CONVERSAS: this.tabela.tableName },
    });
    // GetItem e PutItem na própria tabela, e nada de outras tabelas.
    this.tabela.grantReadWriteData(funcao);

    props.api.addRoutes({
      path: '/api/assistente/conversa',
      methods: [apigwv2.HttpMethod.GET, apigwv2.HttpMethod.PUT],
      integration: new HttpLambdaIntegration('IntegracaoConversa', funcao),
      authorizer: props.authorizer,
    });
  }
}
