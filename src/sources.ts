import type { WebSearch } from "@opencode/plugin/effect";
import { Predicate } from "effect";
import type { Schema } from "effect";

interface InternalSource {
  readonly url: string;
  title?: string;
  published?: number;
  readonly spans: string[];
  readonly seenSpans: Set<string>;
}

export interface SourceFields {
  readonly title?: string;
  readonly published?: number;
  readonly span?: string;
}

export const isSourceURL = (value: string) => {
  if (!URL.canParse(value)) {
    return false;
  }

  const { protocol } = new URL(value);

  return protocol === "http:" || protocol === "https:";
};

export const parsedTimestamp = (value: Schema.Json | undefined) => {
  if (Predicate.isNumber(value) && Number.isFinite(value)) {
    return Math.abs(value) <= 8.64e15 ? value : undefined;
  }

  const parsed =
    Predicate.isString(value) && value.length > 0
      ? Date.parse(value)
      : Number.NaN;

  return Number.isFinite(parsed) ? parsed : undefined;
};

export const sliceSpan = (
  text: string,
  rawStart: Schema.Json | undefined,
  rawEnd: Schema.Json | undefined
) => {
  if (
    !Predicate.isNumber(rawStart) ||
    !Predicate.isNumber(rawEnd) ||
    !Number.isSafeInteger(rawStart) ||
    !Number.isSafeInteger(rawEnd)
  ) {
    return "";
  }

  let start = Math.max(0, Math.min(rawStart, text.length));
  let end = Math.max(start, Math.min(rawEnd, text.length));

  if (start >= end) {
    return "";
  }

  if (start > 0 && (text.codePointAt(start - 1) ?? 0) > 0xff_ff) {
    start -= 1;
  }

  if (end < text.length && (text.codePointAt(end - 1) ?? 0) > 0xff_ff) {
    end += 1;
  }

  return text.slice(start, end);
};

const toResult = (source: InternalSource) => {
  const title =
    source.title === undefined || source.title.length === 0
      ? {}
      : { title: source.title };

  const content =
    source.spans.length === 0 ? {} : { content: source.spans.join(" ") };

  return {
    url: source.url,
    ...title,
    ...content,
    time: source.published === undefined ? {} : { published: source.published },
  } satisfies WebSearch.Result;
};

export class SourceCollector {
  readonly #sources = new Map<string, InternalSource>();

  add(url: string, fields: SourceFields = {}) {
    let source = this.#sources.get(url);

    if (!source) {
      source = { url, spans: [], seenSpans: new Set() };
      this.#sources.set(url, source);
    }

    if (
      (source.title === undefined || source.title.length === 0) &&
      fields.title !== undefined &&
      fields.title.length > 0
    ) {
      source.title = fields.title;
    }

    if (source.published === undefined && fields.published !== undefined) {
      source.published = fields.published;
    }

    const { span } = fields;

    if (span !== undefined && span.length > 0 && !source.seenSpans.has(span)) {
      source.seenSpans.add(span);
      source.spans.push(span);
    }
  }

  toResults() {
    const results: readonly WebSearch.Result[] = [
      ...this.#sources.values(),
    ].map(toResult);

    return results;
  }
}
