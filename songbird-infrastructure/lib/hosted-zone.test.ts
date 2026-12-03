import { describe, expect, it } from 'vitest';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { CI_HOSTED_ZONE_ID_ENV, resolveSongbirdHostedZone } from './hosted-zone';

const ACCOUNT = '000000000000';
const REGION = 'us-east-1';
const LOOKUP_ZONE_ID = 'ZLOOKUPTEST0001';
const LOOKUP_CONTEXT_KEY = `hosted-zone:account=${ACCOUNT}:domainName=songbird.live:region=${REGION}`;

function stackWithHostedZone(context?: Record<string, unknown>): cdk.Stack {
  const app = new cdk.App({ context });
  const stack = new cdk.Stack(app, 'HostedZoneStack', {
    env: { account: ACCOUNT, region: REGION },
  });
  const zone = resolveSongbirdHostedZone(stack);
  new route53.ARecord(stack, 'Record', {
    zone,
    target: route53.RecordTarget.fromIpAddresses('192.0.2.1'),
  });
  return stack;
}

describe('resolveSongbirdHostedZone', () => {
  const previous = process.env[CI_HOSTED_ZONE_ID_ENV];

  function restoreEnv(): void {
    if (previous === undefined) {
      delete process.env[CI_HOSTED_ZONE_ID_ENV];
    } else {
      process.env[CI_HOSTED_ZONE_ID_ENV] = previous;
    }
  }

  it('uses the CI zone id and does not look up Route 53', () => {
    process.env[CI_HOSTED_ZONE_ID_ENV] = '/hostedzone/Z0123456789SYNTHCI';
    try {
      const template = Template.fromStack(stackWithHostedZone());
      template.hasResourceProperties('AWS::Route53::RecordSet', {
        HostedZoneId: 'Z0123456789SYNTHCI',
      });
    } finally {
      restoreEnv();
    }
  });

  it('rejects a CI zone id that is not a hosted zone id', () => {
    process.env[CI_HOSTED_ZONE_ID_ENV] = 'not-a-zone';
    try {
      expect(() => stackWithHostedZone()).toThrow(/SONGBIRD_CI_HOSTED_ZONE_ID/);
    } finally {
      restoreEnv();
    }
  });

  it('looks the zone up from context when the CI variable is unset', () => {
    delete process.env[CI_HOSTED_ZONE_ID_ENV];
    try {
      const template = Template.fromStack(stackWithHostedZone({
        [LOOKUP_CONTEXT_KEY]: {
          Id: `/hostedzone/${LOOKUP_ZONE_ID}`,
          Name: 'songbird.live.',
        },
      }));
      template.hasResourceProperties('AWS::Route53::RecordSet', {
        HostedZoneId: LOOKUP_ZONE_ID,
      });
    } finally {
      restoreEnv();
    }
  });
});
