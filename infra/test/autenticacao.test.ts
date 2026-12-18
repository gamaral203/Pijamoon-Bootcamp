import * as cdk from 'aws-cdk-lib/core';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { PijamoonStack } from '../lib/pijamoon-stack';

const template = Template.fromStack(new PijamoonStack(new cdk.App(), 'TesteAutenticacao'));

test('o User Pool usa o plano Lite, o e-mail como login e exige confirmar o e-mail', () => {
  template.hasResourceProperties('AWS::Cognito::UserPool', {
    UserPoolTier: 'LITE',
    UsernameAttributes: ['email'],
    AutoVerifiedAttributes: ['email'],
    AdminCreateUserConfig: { AllowAdminCreateUserOnly: false }, // o cliente cria a própria conta
    Policies: { PasswordPolicy: Match.objectLike({ MinimumLength: 8, RequireNumbers: true, RequireLowercase: true }) },
  });
});

test('o User Pool sai junto no cdk destroy', () => {
  template.hasResource('AWS::Cognito::UserPool', { DeletionPolicy: 'Delete' });
});

test('o app client do site é público, sem OAuth, e aceita o login por SRP (a senha não sai do navegador)', () => {
  template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
    GenerateSecret: false,
    PreventUserExistenceErrors: 'ENABLED',
    AllowedOAuthFlowsUserPoolClient: false,
  });
  const [cliente] = Object.values(template.findResources('AWS::Cognito::UserPoolClient'));
  // USER_PASSWORD_AUTH ainda ligado durante a troca do login (ver autenticacao.ts)
  expect(cliente.Properties.ExplicitAuthFlows.sort()).toEqual(['ALLOW_REFRESH_TOKEN_AUTH', 'ALLOW_USER_PASSWORD_AUTH', 'ALLOW_USER_SRP_AUTH']);
});

test('rotas de sessão (cookie HttpOnly) sem authorizer: quem prova a identidade é o cookie', () => {
  for (const rota of ['POST /api/sessao', 'DELETE /api/sessao', 'POST /api/sessao/renovar']) {
    const [r] = Object.values(template.findResources('AWS::ApiGatewayV2::Route', { Properties: { RouteKey: rota } }));
    expect(r).toBeDefined();
    expect(r.Properties.AuthorizationType ?? 'NONE').toBe('NONE');
  }
});

test('a Lambda de sessão não tem nenhuma permissão da AWS além dos logs', () => {
  const policies = template.findResources('AWS::IAM::Policy', { Properties: { PolicyName: Match.stringLikeRegexp('FuncaoSessao') } });
  expect(Object.keys(policies)).toHaveLength(0);
});

test('o authorizer do API Gateway confere tokens JWT do User Pool para o app client do site', () => {
  template.hasResourceProperties('AWS::ApiGatewayV2::Authorizer', {
    AuthorizerType: 'JWT',
    IdentitySource: ['$request.header.Authorization'],
    JwtConfiguration: {
      Audience: [{ Ref: Match.stringLikeRegexp('ClienteSite') }],
      Issuer: Match.anyValue(),
    },
  });
});
