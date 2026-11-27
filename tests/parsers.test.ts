import { describe, it, expect } from "vitest";
import { z } from "zod";
import {
  Rez,
  MemoryPatchCatalog,
  parseDelimited,
  parseXml,
  parseYaml,
  parseKeyValue,
  detectFormat,
  parseRawInput,
} from "../src/index.js";

describe("Multi-Format Input Parsers", () => {
  it("should parse CSV with quoted fields and escaped quotes", () => {
    const csv = `container_id,carrier,weight_kg\n"MSKU-1,2","Maersk ""Line""",24500.5\nCMA-99,CMA CGM,32000`;
    const rows = parseDelimited(csv, ",");
    expect(rows).toEqual([
      { container_id: "MSKU-1,2", carrier: 'Maersk "Line"', weight_kg: "24500.5" },
      { container_id: "CMA-99", carrier: "CMA CGM", weight_kg: "32000" },
    ]);
  });

  it("should parse TSV feeds", () => {
    const tsv = `id\tamount\tstatus\nord_1\t99.5\tPAID`;
    const rows = parseDelimited(tsv, "\t");
    expect(rows).toEqual([{ id: "ord_1", amount: "99.5", status: "PAID" }]);
  });

  it("should parse XML with nested tags, attributes, and repeated elements", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <!-- shipment feed -->
    <shipment id="SHP-1">
      <container>MSKU123</container>
      <weight unit="kg">24500</weight>
      <tag>priority</tag>
      <tag>reefer</tag>
    </shipment>`;

    const parsed = parseXml(xml);
    expect(parsed).toEqual({
      shipment: {
        "@attributes": { id: "SHP-1" },
        container: "MSKU123",
        weight: {
          "@attributes": { unit: "kg" },
          "#text": "24500",
        },
        tag: ["priority", "reefer"],
      },
    });
  });

  it("should parse YAML with nested objects, lists, and scalars", () => {
    const yaml = `
    # Shipment config
    container_id: MSKU123
    weight_kg: 24500.5
    hazardous: false
    route:
      origin: NLRTM
      destination: USNYC
    stops:
      - port: GB Felixstowe
      - port: USNYC
    `;
    const parsed = parseYaml(yaml);
    expect(parsed).toEqual({
      container_id: "MSKU123",
      weight_kg: 24500.5,
      hazardous: false,
      route: {
        origin: "NLRTM",
        destination: "USNYC",
      },
      stops: [{ port: "GB Felixstowe" }, { port: "USNYC" }],
    });
  });

  it("should parse key-value / logfmt strings", () => {
    const kv = `container_id=MSKU123 carrier="Maersk Line" weight_kg=24500 active=true`;
    const parsed = parseKeyValue(kv);
    expect(parsed).toEqual({
      container_id: "MSKU123",
      carrier: "Maersk Line",
      weight_kg: 24500,
      active: true,
    });
  });

  it("should auto-detect formats accurately", () => {
    expect(detectFormat('{"a": 1}')).toBe("json");
    expect(detectFormat("<root><a/></root>")).toBe("xml");
    expect(detectFormat("a=1 b=2")).toBe("kv");
    expect(detectFormat("col1,col2\n1,2")).toBe("csv");
    expect(detectFormat("col1\tcol2\n1\t2")).toBe("tsv");
    expect(detectFormat("name: alice\nage: 30")).toBe("yaml");
    expect(detectFormat("unstructured log line without delimiters")).toBe("text");
  });

  it("should pass through raw text when format is text", () => {
    const res = parseRawInput("SHIPMENT:MSKU123|24500", "text");
    expect(res.detectedFormat).toBe("text");
    expect(res.parsed).toBe("SHIPMENT:MSKU123|24500");
  });
});

describe("Rez Multi-Format Ingestion", () => {
  it("should ingest YAML directly against a Zod contract", async () => {
    const Contract = z.object({
      container_id: z.string(),
      weight_kg: z.number().positive(),
      status: z.enum(["IN_TRANSIT", "DELIVERED"]),
    });

    const rez = new Rez({ contract: Contract });
    const res = await rez.ingest({
      source: "yaml_feed",
      payload: `
container_id: MSKU777
weight_kg: 18200
status: IN_TRANSIT
`,
    });

    expect(res.isSuccess()).toBe(true);
    expect(res.data).toEqual({
      container_id: "MSKU777",
      weight_kg: 18200,
      status: "IN_TRANSIT",
    });
  });

  it("should ingest logfmt key-value payloads directly", async () => {
    const Contract = z.object({
      order_id: z.string(),
      amount: z.number(),
      paid: z.boolean(),
    });

    const rez = new Rez({ contract: Contract });
    const res = await rez.ingest({
      source: "kv_feed",
      payload: `order_id=ORD-42 amount=199.95 paid=true`,
    });

    expect(res.isSuccess()).toBe(true);
    expect(res.data).toEqual({
      order_id: "ORD-42",
      amount: 199.95,
      paid: true,
    });
  });

  it("should transform CSV feeds via QuickJS WASM patch on fast-path", async () => {
    const catalog = new MemoryPatchCatalog();
    catalog.savePatch(
      "csv_vendor",
      `
      function transform(raw) {
        return raw.map(function(row) {
          return {
            container_id: row.cntr_no,
            weight_kg: parseFloat(row.gross_lbs) / 2.20462
          };
        });
      }
      `
    );

    const BatchContract = z.array(
      z.object({
        container_id: z.string(),
        weight_kg: z.number().positive(),
      })
    );

    const rez = new Rez({ contract: BatchContract, catalog });
    const res = await rez.ingest({
      source: "csv_vendor",
      format: "csv",
      payload: `cntr_no,gross_lbs\nMSKU100,2204.62\nCMA200,4409.24`,
    });

    expect(res.isSuccess()).toBe(true);
    expect(res.data).toHaveLength(2);
    expect(res.data?.[0].container_id).toBe("MSKU100");
    expect(res.data?.[0].weight_kg).toBeCloseTo(1000, 1);
  });

  it("should transform XML feeds via QuickJS WASM patch on fast-path", async () => {
    const catalog = new MemoryPatchCatalog();
    catalog.savePatch(
      "xml_vendor",
      `
      function transform(raw) {
        var s = raw.Shipment;
        return {
          container_id: s.ContainerID,
          weight_kg: Number(s.Weight["#text"])
        };
      }
      `
    );

    const Contract = z.object({
      container_id: z.string(),
      weight_kg: z.number(),
    });

    const rez = new Rez({ contract: Contract, catalog });
    const res = await rez.ingest({
      source: "xml_vendor",
      payload: `<Shipment><ContainerID>HLXU555</ContainerID><Weight unit="kg">15400</Weight></Shipment>`,
    });

    expect(res.isSuccess()).toBe(true);
    expect(res.data).toEqual({
      container_id: "HLXU555",
      weight_kg: 15400,
    });
  });

  it("should transform unstructured text feeds via QuickJS WASM patch on fast-path", async () => {
    const catalog = new MemoryPatchCatalog();
    catalog.savePatch(
      "raw_text_feed",
      `
      function transform(raw) {
        var parts = String(raw).trim().split("|");
        return {
          container_id: parts[0].replace("ID:", ""),
          weight_kg: Number(parts[1].replace("KG:", ""))
        };
      }
      `
    );

    const Contract = z.object({
      container_id: z.string(),
      weight_kg: z.number(),
    });

    const rez = new Rez({ contract: Contract, catalog });
    const res = await rez.ingest({
      source: "raw_text_feed",
      format: "text",
      payload: "ID:MSKU999|KG:12345",
    });

    expect(res.isSuccess()).toBe(true);
    expect(res.data).toEqual({
      container_id: "MSKU999",
      weight_kg: 12345,
    });
  });
});
