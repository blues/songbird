/**
 * RAG Retrieval Utility
 *
 * Embeds a question using Amazon Titan Text Embeddings v2 and performs
 * a vector similarity search against the analytics.rag_documents table
 * (pgvector on Aurora). Returns a formatted context string ready to
 * inject into the SQL-generation prompt.
 */

import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { RDSDataClient, type Field } from '@aws-sdk/client-rds-data';
import { traceAsyncFn } from './tracing';
import { withBoundChatReader } from './chat-reader-session';

/**
 * Fixed retrieval statement. chat_reader has EXECUTE on this function and no
 * table grant. The embedding and limit are Data API parameters.
 */
export const RAG_MATCH_SQL = `SELECT title, content, doc_type, similarity, pinned
FROM chat_private.match_rag_documents(:embedding, CAST(:match_limit AS integer))`;

const bedrock = new BedrockRuntimeClient({ region: 'us-east-1' });

export interface RetrievedDocument {
  title: string;
  content: string;
  doc_type: string;
  similarity: number;
}

/**
 * Generate an embedding vector for the given text using Amazon Titan Text
 * Embeddings v2 (1024 dimensions, default).
 */
export async function embedText(text: string): Promise<number[]> {
  const response = await bedrock.send(new InvokeModelCommand({
    modelId: 'amazon.titan-embed-text-v2:0',
    contentType: 'application/json',
    accept: 'application/json',
    body: JSON.stringify({ inputText: text }),
  }));

  const body = JSON.parse(new TextDecoder().decode(response.body));
  const embedding = body.embedding;
  if (!Array.isArray(embedding)) {
    throw new Error(`Titan embedding response unexpected shape: ${JSON.stringify(Object.keys(body))}`);
  }
  return embedding as number[];
}

/**
 * Retrieve the top-k most relevant documents for a given question.
 *
 * Uses pgvector cosine distance to find the closest embeddings in
 * analytics.rag_documents. Falls back to an empty array on error so
 * the caller can fall back to static context.
 */
export async function retrieveRelevantContext(
  question: string,
  rds: RDSDataClient,
  clusterArn: string,
  secretArn: string,
  databaseName: string,
  deviceSerialNumbers: string[],
  topK: number = 5
): Promise<RetrievedDocument[]> {
  return traceAsyncFn(
    'rag.retrieve',
    async (span) => {
      span.setAttribute('input.value', question);
      span.setAttribute('retrieval.top_k', topK);

      const embedding = await embedText(question);
      const embeddingStr = `[${embedding.join(',')}]`;

      // Same transaction shape as model SQL: bind scope, read-only, chat_reader.
      // The function returns pinned rows first, then the nearest unpinned rows.
      // chat_session cannot call it, and the statement does not name the table.
      const result = await withBoundChatReader(
        rds,
        { resourceArn: clusterArn, secretArn, database: databaseName },
        deviceSerialNumbers,
        (exec) => exec(
          RAG_MATCH_SQL,
          [
            { name: 'embedding', value: { stringValue: embeddingStr } },
            { name: 'match_limit', value: { longValue: topK } },
          ],
          { includeResultMetadata: true },
        ),
      );

      const docs: RetrievedDocument[] = (result.records || []).map(record => ({
        title: fieldString(record[0]),
        content: fieldString(record[1]),
        doc_type: fieldString(record[2]),
        similarity: fieldNumber(record[3]),
      }));
      const pinnedCount = (result.records || []).filter(record => record[4]?.booleanValue === true).length;

      docs.forEach((doc, i) => {
        span.setAttribute(`retrieval.documents.${i}.document.content`, doc.content);
        span.setAttribute(`retrieval.documents.${i}.document.id`, doc.title);
        span.setAttribute(`retrieval.documents.${i}.document.score`, doc.similarity);
        span.setAttribute(`retrieval.documents.${i}.document.metadata`, JSON.stringify({ doc_type: doc.doc_type }));
      });
      span.setAttribute('retrieval.result_count', docs.length);
      span.setAttribute('retrieval.pinned_count', pinnedCount);
      span.setAttribute('output.value', `Retrieved ${docs.length} documents (${pinnedCount} pinned)`);

      return docs;
    },
    { 'openinference.span.kind': 'RETRIEVER' }
  );
}

function fieldString(field: Field | undefined): string {
  return field?.stringValue || '';
}

function fieldNumber(field: Field | undefined): number {
  if (field?.doubleValue !== undefined) {
    return field.doubleValue;
  }
  if (field?.longValue !== undefined) {
    return field.longValue;
  }
  if (field?.stringValue !== undefined) {
    const parsed = Number(field.stringValue);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/**
 * Format retrieved documents into a context string for the SQL-generation
 * prompt. Groups documents by type for clarity.
 */
export function formatRetrievedContext(docs: RetrievedDocument[]): string {
  if (docs.length === 0) {
    return '';
  }

  const sections: string[] = [];

  const byType: Record<string, RetrievedDocument[]> = {};
  for (const doc of docs) {
    if (!byType[doc.doc_type]) byType[doc.doc_type] = [];
    byType[doc.doc_type].push(doc);
  }

  if (byType['schema']) {
    sections.push('**Relevant Schema:**');
    for (const doc of byType['schema']) {
      sections.push(doc.content);
    }
  }

  if (byType['example']) {
    sections.push('**Similar Query Examples:**');
    for (const doc of byType['example']) {
      sections.push(`${doc.title ? `*${doc.title}*\n` : ''}${doc.content}`);
    }
  }

  if (byType['domain']) {
    sections.push('**Domain Knowledge:**');
    for (const doc of byType['domain']) {
      sections.push(`${doc.title ? `*${doc.title}*: ` : ''}${doc.content}`);
    }
  }

  return sections.join('\n\n');
}
