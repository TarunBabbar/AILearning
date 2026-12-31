import { NextRequest } from "next/server";
import { chatCompletionStream } from "@/lib/openrouter";
import { getTopicsData } from "@/lib/topics-data";
import { prisma } from "@/lib/prisma";
import { getSessionUserId, unauthorized } from "@/lib/session";

type QAItem = { question: string; answer: string; source: string };
type QATopic = { name: string; questions: QAItem[] };
type Match = { text: string; score: number; source: string };

// Keyword-overlap retrieval over ai-topics.json (used for QA + learning).
// Loads topics through lib/topics-data.ts which caches the JSON for 5 min.
function findMatches(question: string, data: QATopic[]): Match[] {
  const qLower = question.toLowerCase();
  const matches: Match[] = [];

  for (const topic of data) {
    for (const q of topic.questions) {
      const qq = q.question.toLowerCase();
      const keywords = qq.split(/\W+/).filter((w) => w.length > 3);
      const hitCount = keywords.filter((k) => qLower.includes(k)).length;
      const ratio = hitCount / Math.max(keywords.length, 1);
      const substrHit = qLower.length > 8 && qq.includes(qLower.slice(0, 12)) ? 0.3 : 0;
      const qWords = qLower.split(/\W+/).filter((w) => w.length > 3);
      const qWordHits = qWords.filter((w) => qq.includes(w)).length;
      const qRatio = qWordHits / Math.max(qWords.length, 1);

      const score = Math.max(ratio + substrHit, qRatio);
      if (score > 0.15) {
        matches.push({ text: `Q: ${q.question}\nA: ${q.answer}`, score, source: q.source });
      }
    }
  }

  return matches;
}

function dedupeMatches(matches: Match[]): Match[] {
  const seenQ = new Set<string>();
  const seenSource = new Set<string>();
  return matches
    .sort((a, b) => b.score - a.score)
    .filter((m) => {
      const qPart = m.text.split("\nA:")[0].replace(/\W+/g, " ").trim().toLowerCase();
      const qKey = `${m.source}|${qPart.slice(0, 60)}`;
      if (seenQ.has(qKey)) return false;
      seenQ.add(qKey);
      const srcKey = m.source.replace(/[ ()\[\]]/g, "");
      if (seenSource.has(srcKey)) return false;
      seenSource.add(srcKey);
      return true;
    });
}

// Keyword retrieval over a document's stored chunks.
function scoreChunks(question: string, chunks: { text: string; index: number }[]): Match[] {
  const qLower = question.toLowerCase();
  const qWords = qLower.split(/\W+/).filter((w) => w.length > 3);
  return chunks
    .map((c) => {
      const text = c.text.toLowerCase();
      const hits = qWords.filter((w) => text.includes(w)).length;
      const score = hits / Math.max(qWords.length, 1);
      return { text: c.text, score, source: `chunk-${c.index}` };
    })
    .filter((m) => m.score > 0.1)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
}

export async function POST(req: NextRequest) {
  const userId = await getSessionUserId(req);
  if (!userId) return unauthorized();

  try {
    const { question, namespace, model, systemMessage, conversationId, module } = await req.json();

    if (!question) {
      return new Response(JSON.stringify({ error: "Question required" }), { status: 400 });
    }

    // ── Retrieval ──
    let results: Match[] = [];

    if (namespace && namespace !== "__default__" && namespace !== "learning") {
      // Document-scoped chat: retrieve from the user's document
      const doc = await prisma.document.findFirst({
        where: { id: namespace, userId },
        include: { chunks: { orderBy: { index: "asc" } } },
      });
      if (doc) {
        results = scoreChunks(question, doc.chunks);
      }
    }

    if (results.length === 0) {
      // QA / learning (or no doc matches) → knowledge base retrieval
      // (lib/topics-data caches the parsed JSON for 5 min — no per-request file read)
      const data = getTopicsData() as unknown as QATopic[];
      results = dedupeMatches(findMatches(question, data)).slice(0, 3);
    }

    // ── Persist conversation (best-effort) ──
    let conversationIdOut: string | null = conversationId || null;
    if (conversationIdOut) {
      const conv = await prisma.conversation.findFirst({
        where: { id: conversationIdOut, userId },
      });
      if (!conv) conversationIdOut = null;
    }

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        const send = (data: unknown) => {
          controller.enqueue(encoder.encode(JSON.stringify(data) + "\n"));
        };

        const sources = results.map((r) => ({
          source: r.source || "unknown",
          score: Math.min(0.99, r.score),
        }));
        send({ type: "sources", content: sources });

        if (results.length === 0) {
          send({
            type: "chunk",
            content:
              "I couldn't find a matching answer. Try rephrasing your question or ask about a QA topic like testing, automation, API, or Agile.",
          });
          send({ type: "done" });
          controller.close();
          return;
        }

        const context = results.map((r) => r.text).join("\n\n---\n\n");
        const sysMsg =
          systemMessage ||
          `You are a senior QA interview coach. The user asked a question, and below are the best-matching Q&A pairs retrieved from the knowledge base.

Use them as your source of truth. If the context contains the information needed, answer the question thoroughly and clearly, in a well-structured format (headings, bullet points, code blocks) that a QA candidate would find easy to understand.

Rules:
- Answer ONLY from the provided context. Do NOT invent facts not present in it.
- Remove duplicated, repeated, or garbled text. Fix obvious spelling errors from the source.
- Do not mention "the context", "the knowledge base", "source", or quote the Q&A verbatim.
- If the context does not contain enough information, say so honestly and suggest what to study.

Context:
${context}`;

        let fullAnswer = "";
        try {
          const chunkSize = 40;
          let buffer = "";
          for await (const piece of chatCompletionStream(
            [
              { role: "system", content: sysMsg },
              { role: "user", content: question },
            ],
            model
          )) {
            buffer += piece;
            fullAnswer += piece;
            while (buffer.length >= chunkSize) {
              send({ type: "chunk", content: buffer.slice(0, chunkSize) });
              buffer = buffer.slice(chunkSize);
            }
          }
          if (buffer.length > 0) {
            send({ type: "chunk", content: buffer });
          }
        } catch (err) {
          console.error("LLM error:", err);
          const reason = (err instanceof Error ? err.message : String(err)).slice(0, 200);
          send({
            type: "chunk",
            content: `Sorry, I couldn't generate an answer right now (${reason}). Please try again or switch the model from the dropdown.`,
          });
        }

        send({ type: "done" });

        // Persist messages best-effort after streaming
        if (conversationIdOut) {
          try {
            await prisma.message.createMany({
              data: [
                { conversationId: conversationIdOut, role: "user", content: question },
                { conversationId: conversationIdOut, role: "assistant", content: fullAnswer, sources },
              ],
            });
          } catch (e) {
            console.error("Failed to persist messages:", e);
          }
        }

        controller.close();
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "application/x-ndjson",
        "Cache-Control": "no-cache",
      },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : "Unknown error" }),
      { status: 500 }
    );
  }
}
