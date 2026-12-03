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
    const rerun = Object.values(functions).find((resource) => {
      const name = resource.Properties?.FunctionName;
      return name === 'songbird-analytics-rerun-query';
    });
    expect(rerun).toBeDefined();
    expect(rerun?.Properties?.Environment?.Variables?.DEVICES_TABLE).toBeDefined();
  }, 20000);
});
