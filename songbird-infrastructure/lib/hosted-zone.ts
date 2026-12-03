import * as route53 from 'aws-cdk-lib/aws-route53';
import { Construct } from 'constructs';

export const SONGBIRD_HOSTED_ZONE_NAME = 'songbird.live';

/**
 * Env var that selects a credential-free hosted zone for `cdk synth`.
 * Set only by `scripts/synth-ci.sh`. Deploy and `cdk diff` leave it unset.
 */
export const CI_HOSTED_ZONE_ID_ENV = 'SONGBIRD_CI_HOSTED_ZONE_ID';

const HOSTED_ZONE_ID = /^Z[A-Z0-9]{10,32}$/;

/**
 * Public Route 53 zone for songbird.live.
 *
 * Credentialed `cdk diff` and `cdk deploy` use `HostedZone.fromLookup`.
 * That lookup needs an account, a region, and either AWS credentials or a
 * cached `cdk.context.json` entry for that account.
 *
 * `cdk.context.json` is gitignored and is not committed. It is an
 * account-specific lookup cache. A placeholder zone id committed under the
 * production account key would make a later deploy skip Route 53 and attach
 * records to the wrong zone. This environment also does not have the live
 * zone id, and the pull-request synth does not need it: the synth exists to
 * bundle Lambda assets.
 *
 * When `SONGBIRD_CI_HOSTED_ZONE_ID` is set, synthesis uses
 * `HostedZone.fromHostedZoneAttributes`. That call does not contact AWS and
 * does not write `cdk.context.json`. The id is not a secret. CI uses a
 * placeholder. Production commands must not set the variable.
 */
export function resolveSongbirdHostedZone(scope: Construct): route53.IHostedZone {
  const hostedZoneId = normalizeHostedZoneId(process.env[CI_HOSTED_ZONE_ID_ENV]);
  if (hostedZoneId) {
    return route53.HostedZone.fromHostedZoneAttributes(scope, 'HostedZone', {
      hostedZoneId,
      zoneName: SONGBIRD_HOSTED_ZONE_NAME,
    });
  }

  return route53.HostedZone.fromLookup(scope, 'HostedZone', {
    domainName: SONGBIRD_HOSTED_ZONE_NAME,
  });
}

function normalizeHostedZoneId(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  const hostedZoneId = trimmed.replace(/^\/hostedzone\//, '');
  if (!HOSTED_ZONE_ID.test(hostedZoneId)) {
    throw new Error(
      `${CI_HOSTED_ZONE_ID_ENV} must be a Route 53 hosted zone id (Z followed by 10 to 32 letters or digits).`,
    );
  }
  return hostedZoneId;
}
