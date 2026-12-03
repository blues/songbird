/**
 * Re-run Query Lambda
 *
 * Re-executes a stored SQL query from chat history to regenerate visualization data.
 * Used when loading historical conversations to render charts/maps.
 *
 * The SQL runs through the same chat_reader transaction as chat-query. The serial
 * list comes from the verified JWT, not from the request body and not from a
 * scan of every device in Aurora.
 */

import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { RDSDataClient } from '@aws-sdk/client-rds-data';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { executeGuardedQuery } from './guarded-query';
import { resolveAssignedSerials } from './device-scope';

const rds = new RDSDataClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const CLUSTER_ARN = process.env.CLUSTER_ARN!;
// chat_session login. Not the cluster master secret used by sync and seed.
const SECRET_ARN = process.env.SECRET_ARN!;
const DATABASE_NAME = process.env.DATABASE_NAME!;
const DEVICES_TABLE = process.env.DEVICES_TABLE || 'songbird-devices';

const CORS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

interface RerunRequest {
  sql: string;
  userEmail?: string;
}

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const request: RerunRequest = JSON.parse(event.body || '{}');
    const claims = (event.requestContext as any)?.authorizer?.jwt?.claims || {};
    const userEmail: string | undefined = claims.email;

    if (!userEmail) {
      return {
        statusCode: 401,
        headers: CORS,
        body: JSON.stringify({ error: 'Unauthorized: missing email claim' }),
      };
    }

    if (!request.sql) {
      return {
        statusCode: 400,
        headers: CORS,
        body: JSON.stringify({ error: 'Missing required fields (sql)' }),
      };
    }

    let deviceSerialNumbers: string[] = [];
    try {
      deviceSerialNumbers = await resolveAssignedSerials(ddb, DEVICES_TABLE, userEmail);
    } catch (error: any) {
      console.warn('Could not look up assigned devices:', error.message);
    }

    if (deviceSerialNumbers.length === 0) {
      return {
        statusCode: 403,
        headers: CORS,
        body: JSON.stringify({ error: 'No devices are assigned to this user' }),
      };
    }

    const data = await executeGuardedQuery(
      rds,
      {
        resourceArn: CLUSTER_ARN,
        secretArn: SECRET_ARN,
        database: DATABASE_NAME,
      },
      request.sql,
      deviceSerialNumbers,
    );

    return {
      statusCode: 200,
      headers: CORS,
      body: JSON.stringify({ data }),
    };
  } catch (error: any) {
    console.error('Rerun query error:', error);
    return {
      statusCode: 500,
      headers: CORS,
      body: JSON.stringify({
        error: error.message || 'Internal server error',
      }),
    };
  }
};
