import { describe, it, expect } from 'vitest';
import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { AnalyticsConstruct } from './analytics-construct';
import { ANALYTICS_SCHEMA_VERSION } from '../lambda/analytics/schema-version';

describe('AnalyticsConstruct schema migration', () => {
  it('re-invokes init-schema on deploy via a schemaVersion property and scopes rerun to devices', () => {
    const app = new App();
    const stack = new Stack(app, 'AnalyticsTest');
    const table = (id: string) => new dynamodb.Table(stack, id, {
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
    });

    new AnalyticsConstruct(stack, 'Analytics', {
      devicesTable: table('Devices'),
      telemetryTable: table('Telemetry'),
      locationsTable: table('Locations'),
      alertsTable: table('Alerts'),
      journeysTable: table('Journeys'),
    });

    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::CloudFormation::CustomResource', {
      schemaVersion: ANALYTICS_SCHEMA_VERSION,
    });

    const functions = template.findResources('AWS::Lambda::Function');
    const byName = (name: string) => Object.values(functions).find((resource) =>
      resource.Properties?.FunctionName === name,
    );
    const rerun = byName('songbird-analytics-rerun-query');
    const chat = byName('songbird-analytics-chat-query');
    const sync = byName('songbird-analytics-sync');
    const seed = byName('songbird-analytics-seed-rag-documents');
    const init = byName('songbird-analytics-init-schema');
    expect(rerun).toBeDefined();
    expect(rerun?.Properties?.Environment?.Variables?.DEVICES_TABLE).toBeDefined();

    const secrets = template.findResources('AWS::SecretsManager::Secret');
    const chatSecret = Object.entries(secrets).find(([, resource]) =>
      resource.Properties?.Name === 'songbird/analytics-chat-session',
    );
    expect(chatSecret).toBeDefined();
    const [chatSecretId, chatSecretResource] = chatSecret!;
    const generated = chatSecretResource.Properties?.GenerateSecretString;
    expect(generated?.GenerateStringKey).toBe('password');
    expect(generated?.SecretStringTemplate).toContain('chat_session');
    expect(generated?.ExcludeCharacters).toContain("'");
    expect(generated?.ExcludeCharacters).toContain('\\');
    template.resourceCountIs('AWS::SecretsManager::RotationSchedule', 0);

    const secretArn = (resource: typeof chat) => resource?.Properties?.Environment?.Variables?.SECRET_ARN;
    expect(secretArn(chat)).toEqual({ Ref: chatSecretId });
    expect(secretArn(rerun)).toEqual({ Ref: chatSecretId });
    expect(secretArn(sync)).not.toEqual(secretArn(chat));
    expect(secretArn(seed)).toEqual(secretArn(sync));
    expect(secretArn(init)).toEqual(secretArn(sync));
    expect(init?.Properties?.Environment?.Variables?.CHAT_SESSION_SECRET_ARN).toEqual({ Ref: chatSecretId });

    const roleId = (resource: typeof chat) => resource?.Properties?.Role?.['Fn::GetAtt']?.[0];
    const policies = template.findResources('AWS::IAM::Policy');
    const statementsFor = (resource: typeof chat) => Object.values(policies)
      .filter((policy) => JSON.stringify(policy.Properties?.Roles ?? []).includes(`"${roleId(resource)}"`))
      .flatMap((policy) => policy.Properties?.PolicyDocument?.Statement ?? []);
    const chatStatements = JSON.stringify(statementsFor(chat));
    const syncStatements = JSON.stringify(statementsFor(sync));
    expect(chatStatements).toContain('rds-data:ExecuteStatement');
    expect(chatStatements).toContain('secretsmanager:GetSecretValue');
    expect(chatStatements).toContain(chatSecretId);
    expect(chatStatements).not.toContain(secretArn(sync).Ref);
    expect(syncStatements).toContain(secretArn(sync).Ref);
    expect(syncStatements).not.toContain(chatSecretId);

    const initResource = template.findResources('AWS::CloudFormation::CustomResource');
    const initId = Object.keys(initResource)[0];
    const dependsOn = chat?.DependsOn;
    const depends = Array.isArray(dependsOn) ? dependsOn : dependsOn ? [dependsOn] : [];
    expect(depends).toContain(initId);
  }, 20000);
});
