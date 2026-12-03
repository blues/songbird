/**
 * Dashboard Construct
 *
 * Defines S3 bucket and CloudFront distribution for hosting
 * the Songbird React dashboard application.
 */

import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as cloudfrontOrigins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53Targets from 'aws-cdk-lib/aws-route53-targets';
import { Construct } from 'constructs';
import * as path from 'path';
import * as fs from 'fs';

/**
 * CloudFront Function source (cloudfront-js-1.0 / ES5.1) that 301-redirects
 * www.<apex> to https://<apex>, keeping the path and query string.
 * Every other host, including the apex, is returned unchanged.
 *
 * Must not throw: a viewer-request function that throws fails the request
 * for every host on the distribution, including the apex.
 */
export function buildWwwRedirectFunctionCode(apexDomain: string): string {
  const wwwHost = `www.${apexDomain}`;
  const apexUrl = `https://${apexDomain}`;
  return [
    'function handler(event) {',
    '  var request = event.request;',
    '  if (normalizedHost(request) !== ' + JSON.stringify(wwwHost) + ') {',
    '    return request;',
    '  }',
    '  var uri = (request && request.uri) || "/";',
    '  var location = ' + JSON.stringify(apexUrl) + ' + uri + querySuffix(request && request.querystring);',
    '  return {',
    '    statusCode: 301,',
    "    statusDescription: 'Moved Permanently',",
    '    headers: {',
    '      location: { value: location },',
    "      'cache-control': { value: 'max-age=3600' }",
    '    }',
    '  };',
    '}',
    'function normalizedHost(request) {',
    '  var headers = request && request.headers;',
    '  var hostHeader = headers && headers.host;',
    '  var host = hostHeader && hostHeader.value ? String(hostHeader.value) : "";',
    '  host = host.toLowerCase();',
    '  var colon = host.indexOf(":");',
    '  if (colon !== -1) {',
    '    host = host.substring(0, colon);',
    '  }',
    '  if (host.length > 0 && host.charAt(host.length - 1) === ".") {',
    '    host = host.substring(0, host.length - 1);',
    '  }',
    '  return host;',
    '}',
    'function querySuffix(querystring) {',
    '  if (!querystring || typeof querystring !== "object") {',
    '    return "";',
    '  }',
    '  var parts = [];',
    '  var keys = Object.keys(querystring);',
    '  for (var i = 0; i < keys.length; i++) {',
    '    var key = keys[i];',
    '    var entry = querystring[key] || {};',
    '    var values = entry.multiValue;',
    '    if (values && values.length) {',
    '      for (var j = 0; j < values.length; j++) {',
    '        var item = values[j] || {};',
    '        parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(item.value != null ? String(item.value) : ""));',
    '      }',
    '    } else {',
    '      parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(entry.value != null ? String(entry.value) : ""));',
    '    }',
    '  }',
    '  return parts.length ? "?" + parts.join("&") : "";',
    '}',
    '',
  ].join('\n');
}

export interface DashboardConstructProps {
  apiUrl: string;
  userPoolId: string;
  userPoolClientId: string;
  domainName?: string;
  hostedZone?: route53.IHostedZone;
}

export class DashboardConstruct extends Construct {
  public readonly bucket: s3.Bucket;
  public readonly distribution: cloudfront.Distribution;
  public readonly distributionUrl: string;

  constructor(scope: Construct, id: string, props: DashboardConstructProps) {
    super(scope, id);

    // ==========================================================================
    // ACM Certificate (if custom domain provided)
    // ==========================================================================
    // www.<domain> is a subject alternative name on the same certificate the
    // apex distribution already uses. ACM cannot add a SAN in place, so the
    // next deploy replaces this certificate. CloudFront keeps serving the
    // previous certificate until the new one is ISSUED and the distribution
    // update finishes. Retain the previous certificate on replacement so it
    // can be reattached if that update misbehaves; stack deletion still
    // deletes the current certificate.
    let certificate: acm.ICertificate | undefined;
    let wwwRedirect: cloudfront.Function | undefined;
    if (props.domainName && props.hostedZone) {
      certificate = new acm.Certificate(this, 'Certificate', {
        domainName: props.domainName,
        subjectAlternativeNames: [`www.${props.domainName}`],
        validation: acm.CertificateValidation.fromDns(props.hostedZone),
      });
      const cfnCertificate = certificate.node.defaultChild as acm.CfnCertificate;
      cfnCertificate.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.RETAIN;

      wwwRedirect = new cloudfront.Function(this, 'WwwRedirect', {
        comment: `301 redirect www.${props.domainName} to https://${props.domainName}`,
        code: cloudfront.FunctionCode.fromInline(buildWwwRedirectFunctionCode(props.domainName)),
        runtime: cloudfront.FunctionRuntime.JS_1_0,
      });
    }

    // ==========================================================================
    // S3 Bucket for Dashboard Assets
    // ==========================================================================
    this.bucket = new s3.Bucket(this, 'DashboardBucket', {
      bucketName: `songbird-dashboard-${cdk.Stack.of(this).account}`,
      // Note: NOT using websiteIndexDocument - using CloudFront with OAC instead
      publicReadAccess: false,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      encryption: s3.BucketEncryption.S3_MANAGED,

      // CORS for API requests (if needed for dev)
      cors: [
        {
          allowedMethods: [s3.HttpMethods.GET],
          allowedOrigins: ['*'],
          allowedHeaders: ['*'],
        },
      ],
    });

    // ==========================================================================
    // CloudFront Distribution with Origin Access Control (OAC)
    // ==========================================================================
    // Using S3BucketOrigin.withOriginAccessControl() which is the recommended approach
    // This automatically creates an OAC and grants the necessary permissions
    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: 'Songbird Dashboard',
      certificate: certificate,
      domainNames:
        props.domainName && props.hostedZone
          ? [props.domainName, `www.${props.domainName}`]
          : props.domainName
            ? [props.domainName]
            : undefined,

      defaultBehavior: {
        origin: cloudfrontOrigins.S3BucketOrigin.withOriginAccessControl(this.bucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        functionAssociations: wwwRedirect
          ? [
              {
                function: wwwRedirect,
                eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
              },
            ]
          : undefined,

        // Response headers for security
        responseHeadersPolicy: new cloudfront.ResponseHeadersPolicy(
          this,
          'SecurityHeaders',
          {
            securityHeadersBehavior: {
              contentTypeOptions: { override: true },
              frameOptions: {
                frameOption: cloudfront.HeadersFrameOption.DENY,
                override: true,
              },
              referrerPolicy: {
                referrerPolicy:
                  cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
                override: true,
              },
              strictTransportSecurity: {
                accessControlMaxAge: cdk.Duration.days(365),
                includeSubdomains: true,
                override: true,
              },
              xssProtection: {
                protection: true,
                modeBlock: true,
                override: true,
              },
            },
          }
        ),
      },

      // Error pages - route all to index.html for SPA
      errorResponses: [
        {
          httpStatus: 403,
          responseHttpStatus: 200,
          responsePagePath: '/index.html',
          ttl: cdk.Duration.seconds(0),
        },
        {
          httpStatus: 404,
          responseHttpStatus: 200,
          responsePagePath: '/index.html',
          ttl: cdk.Duration.seconds(0),
        },
      ],

      // Price class - use all edge locations for global coverage
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,

      // Enable HTTP/2
      httpVersion: cloudfront.HttpVersion.HTTP2,

      // Default root object
      defaultRootObject: 'index.html',
    });

    // Store distribution URL
    this.distributionUrl = props.domainName
      ? `https://${props.domainName}`
      : `https://${this.distribution.distributionDomainName}`;

    // ==========================================================================
    // Route53 A Record (if custom domain provided)
    // ==========================================================================
    if (props.domainName && props.hostedZone) {
      const aliasTarget = route53.RecordTarget.fromAlias(
        new route53Targets.CloudFrontTarget(this.distribution)
      );

      new route53.ARecord(this, 'AliasRecord', {
        zone: props.hostedZone,
        recordName: props.domainName,
        target: aliasTarget,
      });

      // www is not delegated; it lives in the same hosted zone as the apex.
      new route53.ARecord(this, 'WwwAliasRecord', {
        zone: props.hostedZone,
        recordName: `www.${props.domainName}`,
        target: aliasTarget,
      });
    }

    // ==========================================================================
    // Configuration File for Dashboard
    // ==========================================================================
    // Create a config.json that the dashboard will fetch at runtime
    const configContent = JSON.stringify({
      apiUrl: props.apiUrl,
      region: cdk.Stack.of(this).region,
      userPoolId: props.userPoolId,
      userPoolClientId: props.userPoolClientId,
    }, null, 2);

    // Note: The actual dashboard deployment should be done separately
    // after building the React app. This creates a placeholder config.

    // ==========================================================================
    // Outputs for Dashboard Build
    // ==========================================================================
    new cdk.CfnOutput(this, 'DashboardBucketName', {
      value: this.bucket.bucketName,
      description: 'S3 bucket for dashboard deployment',
      exportName: 'SongbirdDashboardBucket',
    });

    new cdk.CfnOutput(this, 'DashboardDistributionId', {
      value: this.distribution.distributionId,
      description: 'CloudFront distribution ID (for cache invalidation)',
      exportName: 'SongbirdDistributionId',
    });

    new cdk.CfnOutput(this, 'DashboardConfig', {
      value: configContent,
      description: 'Dashboard runtime configuration (save as config.json)',
    });
  }
}
