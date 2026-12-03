/**
 * Device serials the analytics chat is allowed to read.
 *
 * The list is resolved from the devices table using the verified JWT email.
 * Callers must not accept a client-supplied serial list.
 */

import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';

export async function resolveAssignedSerials(
  ddb: DynamoDBDocumentClient,
  tableName: string,
  userEmail: string,
): Promise<string[]> {
  const assignedResult = await ddb.send(new ScanCommand({
    TableName: tableName,
    FilterExpression: 'assigned_to = :email OR assigned_to = :emailLower OR assigned_to = :emailUpper',
    ExpressionAttributeValues: {
      ':email': userEmail,
      ':emailLower': userEmail.toLowerCase(),
      ':emailUpper': userEmail.toUpperCase(),
    },
    ProjectionExpression: 'serial_number',
  }));

  return (assignedResult.Items || [])
    .map((item) => item.serial_number as string | undefined)
    .filter((serial): serial is string => typeof serial === 'string' && serial.length > 0);
}
