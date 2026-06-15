import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { Effect } from "effect";

import { upsertCaseBatch } from "../lib/d1.ts";
import { markYearDone } from "../lib/kv.ts";
import { parseCaseLinks } from "../lib/parse.ts";
import type { Env, QueueMessage } from "../types.ts";

type CourtScrapeParams = { readonly court: string; readonly year: number };

export class CourtScrapeWorkflow extends WorkflowEntrypoint<Env, CourtScrapeParams> {
  async run(event: WorkflowEvent<CourtScrapeParams>, step: WorkflowStep): Promise<void> {
    const { court, year } = event.payload;
    const base = `https://beta.nzlii.org/nz/cases/${court}/${year}`;
    const indexUrl = `${base}/`.replace("/nz/cases/", "/cgi-bin/viewtoc/nz/cases/");
    const viewdocBase = base.replace("/nz/cases/", "/cgi-bin/viewdoc/nz/cases/");

    const cases = await step.do("fetch-index", async () => {
      // Use Cloudflare Browser Run quickAction to bypass anti-bot protection on nzlii.org.
      const response = await this.env.BROWSER.quickAction("content", {
        url: indexUrl,
        gotoOptions: { waitUntil: "domcontentloaded" },
      });
      if (!response.ok) {
        console.warn(`Browser Run quickAction error: ${JSON.stringify(await response.text())}`);
        return [];
      }
      const html = await response.text();
      return parseCaseLinks(html, viewdocBase);
    });

    if (cases.length === 0) return;

    await step.do("upsert-cases", () =>
      Effect.runPromise(upsertCaseBatch(this.env.DB, court, year, cases)),
    );

    // One step per 100-message chunk so Cloudflare retries each batch independently
    // if the Queue API rate-limits a specific sendBatch call.
    for (let i = 0; i < cases.length; i += 100) {
      const chunk = cases.slice(i, i + 100);
      await step.do(`enqueue-${Math.floor(i / 100)}`, async () => {
        await this.env.SCRAPE_QUEUE.sendBatch(
          chunk.map(
            (c): MessageSendRequest<QueueMessage> => ({
              body: { court, year, num: c.num, title: c.title, url: c.url },
            }),
          ),
        );
      });
    }

    await step.do("mark-done", async () => {
      const currentYear = new Date().getFullYear();
      if (year < currentYear) {
        await markYearDone(this.env.KV, court, year);
      }
    });
  }
}
