import { describe, it, expect } from 'vitest';
import * as vm from 'vm';
import * as cdk from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { DashboardConstruct, buildWwwRedirectFunctionCode } from './dashboard-construct';

interface RedirectResult {
  statusCode?: number;
  statusDescription?: string;
  headers?: { location?: { value?: string }; 'cache-control'?: { value?: string } };
  uri?: string;
  headersHost?: string;
}

function invokeRedirect(apexDomain: string, request: Record<string, unknown>): RedirectResult {
  const sandbox: { result?: RedirectResult; encodeURIComponent: typeof encodeURIComponent } = {
    encodeURIComponent,
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `${buildWwwRedirectFunctionCode(apexDomain)}\nresult = handler({ request: ${JSON.stringify(request)} });`,
    sandbox
  );
  return sandbox.result ?? {};
}

describe('DashboardConstruct', () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'TestStack', {
    env: { account: '123456789012', region: 'us-east-1' },
  });
  new DashboardConstruct(stack, 'Dashboard', {
    apiUrl: 'https://api.example.com',
    userPoolId: 'us-east-1_testpool',
    userPoolClientId: 'testclientid',
  });
  const template = Template.fromStack(stack);

  it('creates exactly 1 S3 bucket', () => {
    template.resourceCountIs('AWS::S3::Bucket', 1);
  });

  it('creates S3 bucket with block public access', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
  });

  it('creates S3 bucket with S3 managed encryption', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketEncryption: Match.objectLike({
        ServerSideEncryptionConfiguration: Match.arrayWith([
          Match.objectLike({
            ServerSideEncryptionByDefault: {
              SSEAlgorithm: 'AES256',
            },
          }),
        ]),
      }),
    });
  });

  it('creates exactly 1 CloudFront distribution', () => {
    template.resourceCountIs('AWS::CloudFront::Distribution', 1);
  });

  it('configures distribution with default root object', () => {
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        DefaultRootObject: 'index.html',
      }),
    });
  });

  it('configures distribution with HTTP/2', () => {
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        HttpVersion: 'http2',
      }),
    });
  });

  it('configures distribution with PRICE_CLASS_100', () => {
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        PriceClass: 'PriceClass_100',
      }),
    });
  });

  it('configures SPA error responses for 403 and 404', () => {
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        CustomErrorResponses: Match.arrayWith([
          Match.objectLike({
            ErrorCode: 403,
            ResponseCode: 200,
            ResponsePagePath: '/index.html',
          }),
          Match.objectLike({
            ErrorCode: 404,
            ResponseCode: 200,
            ResponsePagePath: '/index.html',
          }),
        ]),
      }),
    });
  });

  it('creates a response headers policy for security headers', () => {
    template.resourceCountIs('AWS::CloudFront::ResponseHeadersPolicy', 1);
    template.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: Match.objectLike({
        SecurityHeadersConfig: Match.objectLike({
          StrictTransportSecurity: Match.objectLike({
            Override: true,
            IncludeSubdomains: true,
          }),
          XSSProtection: Match.objectLike({
            Protection: true,
            ModeBlock: true,
            Override: true,
          }),
          FrameOptions: Match.objectLike({
            FrameOption: 'DENY',
            Override: true,
          }),
          ContentTypeOptions: Match.objectLike({
            Override: true,
          }),
        }),
      }),
    });
  });

  it('creates CfnOutputs for bucket name, distribution ID, and config', () => {
    const outputs = template.findOutputs('*');
    const outputKeys = Object.keys(outputs);

    const hasBucketOutput = outputKeys.some((k) => k.includes('DashboardBucketName'));
    const hasDistributionOutput = outputKeys.some((k) => k.includes('DashboardDistributionId'));
    const hasConfigOutput = outputKeys.some((k) => k.includes('DashboardConfig'));

    expect(hasBucketOutput).toBe(true);
    expect(hasDistributionOutput).toBe(true);
    expect(hasConfigOutput).toBe(true);
  });

  it('does not create ACM certificate or Route53 record without domain', () => {
    template.resourceCountIs('AWS::CertificateManager::Certificate', 0);
    template.resourceCountIs('AWS::Route53::RecordSet', 0);
  });

  it('does not create a www redirect function without a custom domain', () => {
    template.resourceCountIs('AWS::CloudFront::Function', 0);
  });
});

describe('DashboardConstruct custom domain', () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'DomainTestStack', {
    env: { account: '123456789012', region: 'us-east-1' },
  });
  const hostedZone = new route53.HostedZone(stack, 'Zone', {
    zoneName: 'songbird.live',
  });
  new DashboardConstruct(stack, 'Dashboard', {
    apiUrl: 'https://api.example.com',
    userPoolId: 'us-east-1_testpool',
    userPoolClientId: 'testclientid',
    domainName: 'songbird.live',
    hostedZone,
  });
  const template = Template.fromStack(stack);

  it('adds www as a SAN on the CloudFront certificate and retains the previous cert on replacement', () => {
    template.hasResourceProperties('AWS::CertificateManager::Certificate', {
      DomainName: 'songbird.live',
      SubjectAlternativeNames: ['www.songbird.live'],
      ValidationMethod: 'DNS',
      DomainValidationOptions: Match.arrayWith([
        Match.objectLike({ DomainName: 'songbird.live' }),
        Match.objectLike({ DomainName: 'www.songbird.live' }),
      ]),
    });

    const certificates = template.findResources('AWS::CertificateManager::Certificate');
    const certificateId = Object.keys(certificates)[0];
    const certificate = certificates[certificateId];
    expect(certificate.UpdateReplacePolicy).toBe('Retain');
    expect(certificate.DeletionPolicy).toBeUndefined();

    const distributions = template.findResources('AWS::CloudFront::Distribution');
    const distribution = Object.values(distributions)[0] as {
      Properties: {
        DistributionConfig: {
          ViewerCertificate: { AcmCertificateArn: { Ref: string } };
          Aliases: string[];
        };
      };
    };
    expect(distribution.Properties.DistributionConfig.ViewerCertificate.AcmCertificateArn).toEqual({
      Ref: certificateId,
    });
    expect(distribution.Properties.DistributionConfig.Aliases).toEqual([
      'songbird.live',
      'www.songbird.live',
    ]);
  });

  it('creates apex and www alias records pointing at the dashboard distribution', () => {
    const distributionId = Object.keys(template.findResources('AWS::CloudFront::Distribution'))[0];
    const records = template.findResources('AWS::Route53::RecordSet');
    const aliases = Object.values(records).filter((record) => {
      const properties = record.Properties as { Type?: string; AliasTarget?: unknown };
      return properties.Type === 'A' && properties.AliasTarget;
    });

    expect(aliases.map((record) => (record.Properties as { Name: string }).Name).sort()).toEqual([
      'songbird.live.',
      'www.songbird.live.',
    ]);

    for (const record of aliases) {
      const target = (record.Properties as {
        AliasTarget: { DNSName: unknown; HostedZoneId: { 'Fn::FindInMap': unknown } };
      }).AliasTarget;
      expect(target.DNSName).toEqual({ 'Fn::GetAtt': [distributionId, 'DomainName'] });
      expect(target.HostedZoneId['Fn::FindInMap']).toBeDefined();
    }
  });

  it('attaches a viewer-request function that 301s www to the apex', () => {
    template.hasResourceProperties('AWS::CloudFront::Function', {
      FunctionCode: Match.stringLikeRegexp('statusCode: 301'),
      FunctionConfig: Match.objectLike({
        Runtime: 'cloudfront-js-1.0',
        Comment: '301 redirect www.songbird.live to https://songbird.live',
      }),
    });

    const functions = template.findResources('AWS::CloudFront::Function');
    const functionCode = Object.values(functions)[0].Properties?.FunctionCode as string;
    expect(functionCode).toContain('"https://songbird.live"');
    expect(functionCode).toContain('"www.songbird.live"');

    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        DefaultCacheBehavior: Match.objectLike({
          FunctionAssociations: [
            Match.objectLike({
              EventType: 'viewer-request',
            }),
          ],
        }),
      }),
    });
  });

  it('preserves path and query on www and leaves the apex request alone', () => {
    const redirected = invokeRedirect('songbird.live', {
      uri: '/devices/songbird%2001',
      querystring: {
        q: { value: 'hello world' },
        tag: { value: 'a', multiValue: [{ value: 'a' }, { value: 'b' }] },
        flag: { value: '' },
      },
      headers: { host: { value: 'WWW.songbird.live:443' } },
    });
    expect(redirected.statusCode).toBe(301);
    expect(redirected.statusDescription).toBe('Moved Permanently');
    expect(redirected.headers?.location?.value).toBe(
      'https://songbird.live/devices/songbird%2001?q=hello%20world&tag=a&tag=b&flag='
    );

    const apexRequest = {
      uri: '/fleet',
      querystring: { tab: { value: 'map' } },
      headers: { host: { value: 'songbird.live' } },
    };
    expect(invokeRedirect('songbird.live', apexRequest)).toEqual(apexRequest);

    const root = invokeRedirect('songbird.live', {
      uri: '/',
      querystring: {},
      headers: { host: { value: 'www.songbird.live.' } },
    });
    expect(root.headers?.location?.value).toBe('https://songbird.live/');
  });
});
