import { describe, expect, test } from "bun:test";
import { Effect, Layer, Option, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { AppCloudflarePagesModules, appCloudflarePagesModules } from "../index";
import { JiveCliImpl } from "../jive-cli/impl";
import type { OrganizationAction } from "../jive-cli/interface";
import { DomainHostImpl, RECORD_SET_RESOURCE, ZONE_RESOURCE } from "./impl";
import type { IDomainHost } from "./interface";

/** DomainHostImpl against a recording of Jive's command line: `domain-host.zone` and `domain-host.recordSet` actions. */

const ORG = "jive-sh";

function host<A>(answers: ReadonlyArray<unknown>, use: (host: IDomainHost) => EffectGen<A, string>) {
  const asked: Array<OrganizationAction> = [];
  let remaining = answers;
  const layer = pipe(
    DomainHostImpl.Layer,
    Layer.provide(
      JiveCliImpl.mockLayer({
        *on(action: OrganizationAction): EffectGen<unknown, string> {
          asked.push(action);
          const [answer, ...rest] = remaining;
          remaining = rest;
          return answer;
        },
      }),
    ),
  );
  return pipe(
    Effect.result(
      effunct(function* (): EffectGen<A, string, AppCloudflarePagesModules.DomainHost> {
        return yield* use(yield* appCloudflarePagesModules.DomainHost);
      })(),
    ),
    Effect.provide(layer),
    Effect.map((result) => ({ result, asked })),
    Effect.runPromise,
  );
}

function refusingHost<A>(reason: string, use: (host: IDomainHost) => EffectGen<A, string>) {
  const asked: Array<OrganizationAction> = [];
  const layer = pipe(
    DomainHostImpl.Layer,
    Layer.provide(
      JiveCliImpl.mockLayer({
        *on(action: OrganizationAction): EffectGen<unknown, string> {
          asked.push(action);
          return yield* Effect.fail(reason);
        },
      }),
    ),
  );
  return pipe(
    Effect.result(
      effunct(function* (): EffectGen<A, string, AppCloudflarePagesModules.DomainHost> {
        return yield* use(yield* appCloudflarePagesModules.DomainHost);
      })(),
    ),
    Effect.provide(layer),
    Effect.map((result) => ({ result, asked })),
    Effect.runPromise,
  );
}

const onZone = (action: string, input: object): OrganizationAction => ({
  organization: ORG,
  resource: ZONE_RESOURCE,
  action,
  input,
});

const onRecordSet = (action: string, input: object): OrganizationAction => ({
  organization: ORG,
  resource: RECORD_SET_RESOURCE,
  action,
  input,
});

describe("domain-host.zone", () => {
  test("getZone reads found and missing zones via domain-host.zone get", async () => {
    const zone = { id: "jive.sh", name: "jive.sh", nameServers: ["ns1.cloudflare.com", "ns2.cloudflare.com"] };
    const found = await host([{ status: "found", resource: zone }], (dns) => dns.getZone(ORG, "jive.sh"));
    expect(found.result).toEqual(expect.objectContaining({ _tag: "Success", success: Option.some(zone) }));
    expect(found.asked).toEqual([onZone("get", { id: "jive.sh" })]);

    const missing = await host([{ status: "missing" }], (dns) => dns.getZone(ORG, "docs.jive.sh"));
    expect(missing.result).toEqual(expect.objectContaining({ _tag: "Success", success: Option.none() }));
    expect(missing.asked).toEqual([onZone("get", { id: "docs.jive.sh" })]);
  });

  test("getZone fails clearly when refused, naming the required read permission", async () => {
    const { result } = await refusingHost('repository:1 has no grant of "read" on the zone "jive.sh"', (dns) => dns.getZone(ORG, "jive.sh"));
    expect(result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining('domain-host.zone get requires the "read" permission on "jive.sh"'),
      }),
    );
  });
});

describe("domain-host.recordSet", () => {
  test("getRecordSet sends canonical id, handles found (automatic and explicit TTL) and missing, and names read permission on refusal", async () => {
    const subdomain = {
      id: "jive.sh/docs/cname",
      zone: "jive.sh",
      name: "docs",
      type: "CNAME",
      values: ["jive-sh.github.io"],
      ttlSeconds: JSON.parse("null"),
    };
    const foundSubdomain = await host([{ status: "found", resource: subdomain }], (dns) => dns.getRecordSet(ORG, "jive.sh/docs/cname"));
    expect(foundSubdomain.result).toEqual(
      expect.objectContaining({
        _tag: "Success",
        success: Option.some({
          id: "jive.sh/docs/cname",
          zone: "jive.sh",
          name: "docs",
          type: "CNAME",
          values: ["jive-sh.github.io"],
          maybeTtlSeconds: Option.none(),
        }),
      }),
    );
    expect(foundSubdomain.asked).toEqual([onRecordSet("get", { id: "jive.sh/docs/cname" })]);

    const apex = {
      id: "jive.sh/@/cname",
      zone: "jive.sh",
      name: "@",
      type: "CNAME",
      values: ["jive-sh-site.pages.dev"],
      ttlSeconds: 300,
    };
    const foundApex = await host([{ status: "found", resource: apex }], (dns) => dns.getRecordSet(ORG, "jive.sh/@/cname"));
    expect(foundApex.result).toEqual(
      expect.objectContaining({
        _tag: "Success",
        success: Option.some({
          id: "jive.sh/@/cname",
          zone: "jive.sh",
          name: "@",
          type: "CNAME",
          values: ["jive-sh-site.pages.dev"],
          maybeTtlSeconds: Option.some(300),
        }),
      }),
    );
    expect(foundApex.asked).toEqual([onRecordSet("get", { id: "jive.sh/@/cname" })]);

    const missing = await host([{ status: "missing" }], (dns) => dns.getRecordSet(ORG, "jive.sh/docs/cname"));
    expect(missing.result).toEqual(expect.objectContaining({ _tag: "Success", success: Option.none() }));
    expect(missing.asked).toEqual([onRecordSet("get", { id: "jive.sh/docs/cname" })]);

    const refused = await refusingHost('has no grant of "read" on the recordSet "jive.sh/docs/cname"', (dns) => dns.getRecordSet(ORG, "jive.sh/docs/cname"));
    expect(refused.result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining('domain-host.recordSet get requires the "read" permission on "jive.sh/docs/cname"'),
      }),
    );
  });

  test("createRecordSet sends spec, decodes the created record set, and names exact write permission on refusal or conflict", async () => {
    const spec = { zone: "jive.sh", name: "docs", type: "CNAME", values: ["jive-sh-docs.pages.dev"] };
    const created = { id: "jive.sh/docs/cname", ...spec, ttlSeconds: JSON.parse("null") };
    const { result, asked } = await host([{ status: "ready", resource: created }], (dns) => dns.createRecordSet(ORG, spec));
    expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: { id: "jive.sh/docs/cname", ...spec, maybeTtlSeconds: Option.none() } }));
    expect(asked).toEqual([onRecordSet("create", { spec })]);

    const refused = await refusingHost('has no grant of "write" on the recordSet "jive.sh/docs/cname"', (dns) => dns.createRecordSet(ORG, spec));
    expect(refused.result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining('domain-host.recordSet create requires the "write" permission on "jive.sh/docs/cname"'),
      }),
    );

    const conflict = await refusingHost('Conflicting A record exists at "@" in zone "jive.sh"', (dns) =>
      dns.createRecordSet(ORG, { zone: "jive.sh", name: "@", type: "CNAME", values: ["jive-sh-docs.pages.dev"] }),
    );
    expect(conflict.result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining('domain-host.recordSet create requires the "write" permission on "jive.sh/@/cname"'),
      }),
    );
  });

  test("updateRecordSet sends id and changes.values, and fails clearly on missing or refusal", async () => {
    const base = { id: "jive.sh/docs/cname", zone: "jive.sh", name: "docs", type: "CNAME", values: ["jive-sh-docs.pages.dev"] };
    const { result, asked } = await host([{ status: "ready", resource: { ...base, ttlSeconds: JSON.parse("null") } }], (dns) =>
      dns.updateRecordSet(ORG, { id: "jive.sh/docs/cname", values: ["jive-sh-docs.pages.dev"] }),
    );
    expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: { ...base, maybeTtlSeconds: Option.none() } }));
    expect(asked).toEqual([onRecordSet("update", { id: "jive.sh/docs/cname", changes: { values: ["jive-sh-docs.pages.dev"] } })]);

    const missing = await host([{ status: "missing" }], (dns) => dns.updateRecordSet(ORG, { id: "jive.sh/docs/cname", values: ["jive-sh-docs.pages.dev"] }));
    expect(missing.result).toEqual(
      expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining('DNS record set "jive.sh/docs/cname" no longer exists') }),
    );

    const refused = await refusingHost('has no grant of "write" on the recordSet "jive.sh/docs/cname"', (dns) =>
      dns.updateRecordSet(ORG, { id: "jive.sh/docs/cname", values: ["jive-sh-docs.pages.dev"] }),
    );
    expect(refused.result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining('domain-host.recordSet update requires the "write" permission on "jive.sh/docs/cname"'),
      }),
    );
  });

  test("fails when a connector answer does not match the expected schema", async () => {
    const { result } = await host([{ status: "bogus" }], (dns) => dns.getRecordSet(ORG, "jive.sh/docs/cname"));
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining("answered in a shape this abstract doesn't read") }));
  });
});
