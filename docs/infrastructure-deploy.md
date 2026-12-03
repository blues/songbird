# Infrastructure deploy

`songbird-infrastructure` deploys from GitHub Actions with GitHub OIDC. There are no long-lived AWS keys in the workflow.

| Event | Job | AWS |
| --- | --- | --- |
| Pull request touching `songbird-infrastructure/**` | `diff` in [deploy-infrastructure.yml](../.github/workflows/deploy-infrastructure.yml) | Read-only plan role, `cdk diff --no-change-set` |
| Push to `main` touching `songbird-infrastructure/**`, or `workflow_dispatch` | `deploy` | Deploy role, `cdk deploy --all --require-approval never`, after the `infrastructure-production` environment is approved |
| Every infrastructure pull request | `test` in [test-infrastructure.yml](../.github/workflows/test-infrastructure.yml) | No credentials. `npm run synth:ci` bundles Lambda assets |

The app defines one stack, `SongbirdStack` (`bin/songbird.ts`). `cdk deploy --all` deploys that stack.

Create the `infrastructure-production` environment (required reviewer `bsatrom`, deployment branches limited to `main`) BEFORE merging. Otherwise the first push to `main` auto-creates that environment with no protection.

`cdk diff` comments are public on this repository. They can show IAM, ARNs, and the hosted zone id.

Account and region: `.github/workflows/deploy-dashboard.yml` publishes to bucket `songbird-dashboard-163050375163` in `us-east-1`. Use that account if it is the one that owns `SongbirdStack`. The bootstrap qualifier below is the CDK default `hnb659fds`. Replace it if this account was bootstrapped with another qualifier.

## 1. CDK bootstrap roles

These roles already exist after `cdk bootstrap` in the Songbird account and `us-east-1`:

- `cdk-hnb659fds-deploy-role-ACCOUNT-us-east-1`
- `cdk-hnb659fds-file-publishing-role-ACCOUNT-us-east-1`
- `cdk-hnb659fds-image-publishing-role-ACCOUNT-us-east-1`
- `cdk-hnb659fds-lookup-role-ACCOUNT-us-east-1`

Default bootstrap trusts the account root, so a role in the same account can assume them when its identity policy allows `sts:AssumeRole`. If bootstrap was run with `--trust` limited to other principals, add both CI role ARNs to that trust. The lookup role also needs the plan role on `--trust-for-lookup` when that flag was used.

Confirm:

```bash
aws iam get-role \
  --role-name cdk-hnb659fds-lookup-role-ACCOUNT-us-east-1 \
  --query Role.AssumeRolePolicyDocument
```

## 2. GitHub OIDC provider

Create the provider once per account. Skip this step if `token.actions.githubusercontent.com` is already listed.

```bash
aws iam list-open-id-connect-providers
```

Provider URL: `https://token.actions.githubusercontent.com`

Client ID: `sts.amazonaws.com`

IAM still requires a thumbprint. AWS no longer uses it to validate GitHub's certificate. Use `6938fd4d98bab03faadb97b34396831e3780aea1`.

```bash
aws iam create-open-id-connect-provider \
  --url https://token.actions.githubusercontent.com \
  --client-id-list sts.amazonaws.com \
  --thumbprint-list 6938fd4d98bab03faadb97b34396831e3780aea1
```

## 3. Plan role (read-only)

Name: `songbird-gha-infra-plan`

Trust policy. `sub` is only `repo:blues/songbird:pull_request`. A `pull_request` run executes in the base repository, so a minted token's `sub` would also be `repo:blues/songbird:pull_request`. Fork pull requests do not receive that token: GitHub does not issue an `id-token` on fork `pull_request` runs, and it downgrades write permissions to read.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::ACCOUNT:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": "repo:blues/songbird:pull_request"
        }
      }
    }
  ]
}
```

Permissions. The plan role assumes the CDK lookup role and can read the stack. It cannot assume the deploy, file-publishing, or image-publishing roles. The workflow passes `--no-change-set`, so diff reads the template through the lookup role and does not create a change set.

`cdk diff` in current CDK uses the lookup role for the template read (`accessStackForLookup`). The direct read statements cover a caller-credential read of the same APIs.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AssumeLookupRole",
      "Effect": "Allow",
      "Action": "sts:AssumeRole",
      "Resource": "arn:aws:iam::ACCOUNT:role/cdk-hnb659fds-lookup-role-ACCOUNT-us-east-1"
    },
    {
      "Sid": "ReadStack",
      "Effect": "Allow",
      "Action": [
        "cloudformation:DescribeStacks",
        "cloudformation:DescribeStackEvents",
        "cloudformation:DescribeStackResource",
        "cloudformation:DescribeStackResources",
        "cloudformation:GetTemplate",
        "cloudformation:GetTemplateSummary",
        "cloudformation:ListStackResources",
        "cloudformation:ListStacks"
      ],
      "Resource": "*"
    },
    {
      "Sid": "ReadHostedZoneAndAzs",
      "Effect": "Allow",
      "Action": [
        "route53:GetHostedZone",
        "route53:ListHostedZones",
        "route53:ListHostedZonesByName",
        "route53:ListResourceRecordSets",
        "route53:ListTagsForResource",
        "ec2:DescribeAvailabilityZones"
      ],
      "Resource": "*"
    }
  ]
}
```

## 4. Deploy role

Name: `songbird-gha-infra-deploy`

Trust policy. `sub` is only the GitHub environment. A pull request cannot assume this role. `job_workflow_ref` pins the workflow file on `main`. Update that string if the workflow path changes.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::ACCOUNT:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": "repo:blues/songbird:environment:infrastructure-production",
          "token.actions.githubusercontent.com:job_workflow_ref": "blues/songbird/.github/workflows/deploy-infrastructure.yml@refs/heads/main"
        }
      }
    }
  ]
}
```

Permissions. This role only assumes the four CDK bootstrap roles. Those roles publish assets and call CloudFormation. It is not an admin role.

Set the role max session to at least 7200 seconds. The workflow requests `role-duration-seconds: 7200`.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AssumeCdkBootstrapRoles",
      "Effect": "Allow",
      "Action": "sts:AssumeRole",
      "Resource": [
        "arn:aws:iam::ACCOUNT:role/cdk-hnb659fds-deploy-role-ACCOUNT-us-east-1",
        "arn:aws:iam::ACCOUNT:role/cdk-hnb659fds-file-publishing-role-ACCOUNT-us-east-1",
        "arn:aws:iam::ACCOUNT:role/cdk-hnb659fds-image-publishing-role-ACCOUNT-us-east-1",
        "arn:aws:iam::ACCOUNT:role/cdk-hnb659fds-lookup-role-ACCOUNT-us-east-1"
      ]
    }
  ]
}
```

## 5. GitHub environment

Create this before the workflow runs on `main`.

Repository: `blues/songbird` → Settings → Environments → New environment.

- Name: `infrastructure-production` (exact)
- Required reviewers: `bsatrom`
- Deployment branches and tags: selected branches, rule `main` only

The branch rule is what stops a pull request from declaring `environment: infrastructure-production` and assuming the deploy role. The required reviewer is what holds a push to `main` until Brandon approves it.

Environment variable (Variables, not Secrets):

| Name | Value |
| --- | --- |
| `AWS_DEPLOY_ROLE_ARN` | `arn:aws:iam::ACCOUNT:role/songbird-gha-infra-deploy` |

Keep this variable on the environment. A repository variable would be visible to pull request jobs.

## 6. Repository variables

Settings → Secrets and variables → Actions → Variables. These are `vars.*` in the workflow. Do not put them in Secrets, and do not hardcode the ARNs.

| Name | Value |
| --- | --- |
| `AWS_PLAN_ROLE_ARN` | `arn:aws:iam::ACCOUNT:role/songbird-gha-infra-plan` |
| `AWS_REGION` | `us-east-1` |

`AWS_REGION` is optional. The workflow uses `us-east-1` when it is unset.

Until `AWS_PLAN_ROLE_ARN` exists, the pull request `diff` job skips `cdk diff`, posts that it skipped, and stays green. The `deploy` job fails closed if `AWS_DEPLOY_ROLE_ARN` is missing.

## 7. One-time verification

1. `aws iam get-open-id-connect-provider` on `arn:aws:iam::ACCOUNT:oidc-provider/token.actions.githubusercontent.com` shows client ID `sts.amazonaws.com`.
2. `aws iam get-role --role-name songbird-gha-infra-plan` shows the `pull_request` subject above, and the policy allows `sts:AssumeRole` only on the lookup role plus the read actions.
3. `aws iam get-role --role-name songbird-gha-infra-deploy` shows the `environment:infrastructure-production` subject and `job_workflow_ref` above, and the policy allows `sts:AssumeRole` only on the four bootstrap roles.
4. The environment `infrastructure-production` lists `bsatrom` as a required reviewer and allows deployment branch `main` only.
5. Open a pull request that touches `songbird-infrastructure/**` from this repo (not a fork). The `diff` job comments once, then updates that same comment. The comment is a `cdk diff --no-change-set` result. `SongbirdStack` should not gain a CDK change set from that run.
6. Merge to `main`. The `deploy` job waits on `infrastructure-production` until `bsatrom` approves. After approval it runs `cdk deploy --all --require-approval never`.
7. A pull request from a fork logs `This pull request comes from a fork` and does not run "Assume plan role".

## Credential-free synth

`cdk.context.json` is gitignored (`.gitignore`) and is not in the tree. Committing one would cache account lookups. A placeholder hosted zone id under the production account key would make `cdk deploy` skip the live `HostedZone.fromLookup` and attach DNS to the wrong zone.

`scripts/synth-ci.sh` (`npm run synth:ci`) does all of the following:

- Sets `CDK_DEFAULT_ACCOUNT=000000000000`, `CDK_DEFAULT_REGION=us-east-1`, `AWS_REGION=us-east-1`, and `AWS_DEFAULT_REGION=us-east-1`. The CLI replaces `CDK_DEFAULT_REGION` with the SDK default region when it starts the app, so those AWS region variables have to match or the availability-zone context key misses. The dummy account is not the Songbird account, so the context key cannot match a real deploy.
- Sets `SONGBIRD_CI_HOSTED_ZONE_ID` (default `Z0123456789SYNTHCI`). `resolveSongbirdHostedZone` then uses `HostedZone.fromHostedZoneAttributes` and does not call Route 53 or write `cdk.context.json`.
- Seeds `availability-zones:account=000000000000:region=us-east-1` for the VPC's `maxAzs: 2` lookup, then restores or deletes `cdk.context.json`.
- Unsets AWS credential variables and passes `cdk synth SongbirdStack --no-lookups`.

`cdk diff` and `cdk deploy` leave `SONGBIRD_CI_HOSTED_ZONE_ID` unset, so they still look up `songbird.live`.

## Optional CloudFormation for the two roles

Apply this on its own. Do not add it to `SongbirdStack`. It assumes the GitHub OIDC provider from step 2 already exists. Replace nothing: `AWS::AccountId` fills the account.

```yaml
AWSTemplateFormatVersion: "2010-09-09"
Description: Songbird GitHub OIDC roles for infrastructure plan and deploy. Not part of SongbirdStack.
Parameters:
  BootstrapQualifier:
    Type: String
    Default: hnb659fds
  DeployRegion:
    Type: String
    Default: us-east-1
Resources:
  PlanRole:
    Type: AWS::IAM::Role
    Properties:
      RoleName: songbird-gha-infra-plan
      MaxSessionDuration: 3600
      AssumeRolePolicyDocument:
        Version: "2012-10-17"
        Statement:
          - Effect: Allow
            Principal:
              Federated: !Sub "arn:aws:iam::${AWS::AccountId}:oidc-provider/token.actions.githubusercontent.com"
            Action: sts:AssumeRoleWithWebIdentity
            Condition:
              StringEquals:
                token.actions.githubusercontent.com:aud: sts.amazonaws.com
                token.actions.githubusercontent.com:sub: repo:blues/songbird:pull_request
      Policies:
        - PolicyName: songbird-gha-infra-plan
          PolicyDocument:
            Version: "2012-10-17"
            Statement:
              - Sid: AssumeLookupRole
                Effect: Allow
                Action: sts:AssumeRole
                Resource: !Sub "arn:aws:iam::${AWS::AccountId}:role/cdk-${BootstrapQualifier}-lookup-role-${AWS::AccountId}-${DeployRegion}"
              - Sid: ReadStack
                Effect: Allow
                Action:
                  - cloudformation:DescribeStacks
                  - cloudformation:DescribeStackEvents
                  - cloudformation:DescribeStackResource
                  - cloudformation:DescribeStackResources
                  - cloudformation:GetTemplate
                  - cloudformation:GetTemplateSummary
                  - cloudformation:ListStackResources
                  - cloudformation:ListStacks
                Resource: "*"
              - Sid: ReadHostedZoneAndAzs
                Effect: Allow
                Action:
                  - route53:GetHostedZone
                  - route53:ListHostedZones
                  - route53:ListHostedZonesByName
                  - route53:ListResourceRecordSets
                  - route53:ListTagsForResource
                  - ec2:DescribeAvailabilityZones
                Resource: "*"
  DeployRole:
    Type: AWS::IAM::Role
    Properties:
      RoleName: songbird-gha-infra-deploy
      MaxSessionDuration: 7200
      AssumeRolePolicyDocument:
        Version: "2012-10-17"
        Statement:
          - Effect: Allow
            Principal:
              Federated: !Sub "arn:aws:iam::${AWS::AccountId}:oidc-provider/token.actions.githubusercontent.com"
            Action: sts:AssumeRoleWithWebIdentity
            Condition:
              StringEquals:
                token.actions.githubusercontent.com:aud: sts.amazonaws.com
                token.actions.githubusercontent.com:sub: repo:blues/songbird:environment:infrastructure-production
                token.actions.githubusercontent.com:job_workflow_ref: blues/songbird/.github/workflows/deploy-infrastructure.yml@refs/heads/main
      Policies:
        - PolicyName: songbird-gha-infra-deploy
          PolicyDocument:
            Version: "2012-10-17"
            Statement:
              - Sid: AssumeCdkBootstrapRoles
                Effect: Allow
                Action: sts:AssumeRole
                Resource:
                  - !Sub "arn:aws:iam::${AWS::AccountId}:role/cdk-${BootstrapQualifier}-deploy-role-${AWS::AccountId}-${DeployRegion}"
                  - !Sub "arn:aws:iam::${AWS::AccountId}:role/cdk-${BootstrapQualifier}-file-publishing-role-${AWS::AccountId}-${DeployRegion}"
                  - !Sub "arn:aws:iam::${AWS::AccountId}:role/cdk-${BootstrapQualifier}-image-publishing-role-${AWS::AccountId}-${DeployRegion}"
                  - !Sub "arn:aws:iam::${AWS::AccountId}:role/cdk-${BootstrapQualifier}-lookup-role-${AWS::AccountId}-${DeployRegion}"
Outputs:
  PlanRoleArn:
    Value: !GetAtt PlanRole.Arn
  DeployRoleArn:
    Value: !GetAtt DeployRole.Arn
```
