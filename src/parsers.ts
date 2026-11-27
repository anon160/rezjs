/**
 * Pure Web-Standards multi-format input parsers for Rez (rezjs).
 * Powered by papaparse, fast-xml-parser, and yaml (zero node:* dependencies).
 */

import Papa from "papaparse";
import { XMLParser } from "fast-xml-parser";
import YAML from "yaml";

export type InputFormat = "auto" | "json" | "csv" | "tsv" | "xml" | "yaml" | "kv" | "text";
export type DetectedFormat = Exclude<InputFormat, "auto">;

export interface ParsedInput {
  parsed: any;
  detectedFormat: DetectedFormat;
  rawText?: string;
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  attributesGroupName: "@attributes",
  textNodeName: "#text",
  parseTagValue: false,
  trimValues: true,
  ignorePiTags: true,
});

/**
 * Parses a scalar string value into boolean, null, number, or trimmed/unquoted string.
 */
function parseScalar(raw: string): any {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return trimmed;
}

/**
 * RFC-4180 compliant CSV/TSV parser via `papaparse`.
 * Returns an array of row objects keyed by the header row.
 */
export function parseDelimited(text: string, delimiter: string = ","): Record<string, string>[] {
  const result = Papa.parse<Record<string, string>>(text.trim(), {
    header: true,
    delimiter,
    skipEmptyLines: true,
    transformHeader: (header) => header.trim(),
    transform: (value) => value.trim(),
  });
  return result.data;
}

/**
 * Parses XML feeds via `fast-xml-parser`.
 * Repeated sibling tags are grouped into arrays; attributes are stored under `@attributes`.
 */
export function parseXml(xmlText: string): Record<string, any> {
  return xmlParser.parse(xmlText) ?? {};
}

/**
 * Parses YAML feeds via `yaml`.
 */
export function parseYaml(yamlText: string): any {
  return YAML.parse(yamlText) ?? {};
}

/**
 * Parses key-value / logfmt / .env style strings into a flat object.
 * Supports `key=value`, `key="quoted value"`, and newline or space separation.
 */
export function parseKeyValue(text: string): Record<string, any> {
  const result: Record<string, any> = {};
  const kvRegex = /([a-zA-Z0-9_.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+))/g;
  let match: RegExpExecArray | null;

  while ((match = kvRegex.exec(text)) !== null) {
    const key = match[1];
    if (match[2] !== undefined) {
      result[key] = match[2];
    } else if (match[3] !== undefined) {
      result[key] = match[3];
    } else {
      result[key] = parseScalar(match[4]);
    }
  }

  return result;
}

/**
 * Heuristically detects the format of a raw string payload.
 */
export function detectFormat(text: string): DetectedFormat {
  const trimmed = text.trim();
  if (!trimmed) return "text";

  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      JSON.parse(trimmed);
      return "json";
    } catch {
      // Fall through to other formats
    }
  }

  if (trimmed.startsWith("<") && /<\/[a-zA-Z0-9_:-]+>|\/>/.test(trimmed)) {
    return "xml";
  }

  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);

  // Check logfmt / key=value
  const kvMatches = trimmed.match(/(?:^|\s)[a-zA-Z0-9_.-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s]+)/g);
  if (kvMatches && kvMatches.length >= 2 && !trimmed.includes(": ")) {
    return "kv";
  }
  if (lines.length >= 1 && lines.every((l) => /^[a-zA-Z0-9_.-]+\s*=/.test(l.trim()))) {
    return "kv";
  }

  // Check TSV / CSV (at least header + 1 data row)
  if (lines.length >= 2) {
    if (lines[0].includes("\t") && lines[1].includes("\t")) {
      return "tsv";
    }
    if (lines[0].includes(",") && lines[1].includes(",") && !lines[0].includes(": ")) {
      return "csv";
    }
  }

  // Check YAML
  if (
    lines.some((l) => /^[a-zA-Z0-9_.-]+:\s*(.+)?$/.test(l.trim())) ||
    lines.some((l) => /^-\s+.+/.test(l.trim()))
  ) {
    return "yaml";
  }

  return "text";
}

/**
 * Normalizes any raw input (object, array, or formatted string) into a parsed JS value
 * along with its detected format.
 */
export function parseRawInput(input: unknown, format: InputFormat = "auto"): ParsedInput {
  if (typeof input !== "string") {
    const resolvedFormat: DetectedFormat = format === "auto" ? "json" : format;
    return {
      parsed: input,
      detectedFormat: resolvedFormat,
    };
  }

  const detectedFormat: DetectedFormat = format === "auto" ? detectFormat(input) : format;

  switch (detectedFormat) {
    case "json":
      return {
        parsed: JSON.parse(input),
        detectedFormat: "json",
        rawText: input,
      };
    case "csv":
      return {
        parsed: parseDelimited(input, ","),
        detectedFormat: "csv",
        rawText: input,
      };
    case "tsv":
      return {
        parsed: parseDelimited(input, "\t"),
        detectedFormat: "tsv",
        rawText: input,
      };
    case "xml":
      return {
        parsed: parseXml(input),
        detectedFormat: "xml",
        rawText: input,
      };
    case "yaml":
      return {
        parsed: parseYaml(input),
        detectedFormat: "yaml",
        rawText: input,
      };
    case "kv":
      return {
        parsed: parseKeyValue(input),
        detectedFormat: "kv",
        rawText: input,
      };
    case "text":
    default:
      return {
        parsed: input,
        detectedFormat: "text",
        rawText: input,
      };
  }
}
