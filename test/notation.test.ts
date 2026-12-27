import { describe, expect, it } from "vitest";
import { compareValues } from "../src/analyze/notation.js";

// Every pair is made up. The third entry is the field that the value is sent in, when that matters.
type Pair = [unknown, unknown, string?];

const same: Record<string, Pair[]> = {
  "phone numbers": [
    ["+447700900123", "+44 7700 900123"], ["+447700900123", "+44 (0)7700 900-123"], ["+15550991234", "+1 (555) 099-1234"],
    ["+447700900123", "tel:+44-7700-900123"], ["+447700900123", "00447700900123"], ["+447700900123", "447700900123"],
    ["07700 900123", "07700900123", "phone"], ["555.099.1234", "(555) 099-1234", "contact.mobile"],
  ],
  "email addresses": [["Ana@X.test", "ana@x.test"], ["ana@x.test", "Ana Diaz <Ana@x.test>"], ["ana@x.test", " ana@x.test "], ["ana@x.test", "mailto:ana@x.test"]],
  "moments": [
    ["2027-01-10T14:00:00+00:00", "2027-01-10T14:00:00Z"], ["2027-01-10T14:00:00Z", "2027-01-10T15:00:00+01:00"], ["2027-01-10T14:00:00.000Z", "2027-01-10T14:00Z"],
    ["2027-01-10T23:30:00Z", "2027-01-11T05:00:00+05:30"], ["2027-01-10 14:00:00 UTC", "2027-01-10T14:00:00Z"], ["Sun, 10 Jan 2027 14:00:00 GMT", "2027-01-10T14:00:00Z"],
    ["20270110T140000Z", "2027-01-10T14:00:00Z"], ["2027-01-10T14:00:00+0000", "2027-01-10T14:00:00+00"], [1799589600, "2027-01-10T14:00:00Z"], ["2027-01-10T14:00:00Z", "1799589600000"],
    ["2027-01-10T14:00", "2027-01-10 14:00:00"], ["2027-01-10T14:00:00", "January 10, 2027 at 2:00 PM"],
  ],
  "days and hours": [
    ["2027-01-10", "10 January 2027"], ["2027-01-10", "Jan 10, 2027"], ["2027-01-10", "2027/1/10"], ["2027-01-13", "13/01/2027"], ["2027-01-13", "01/13/2027"], ["2027-02-01", "01.02.2027"],
    ["2027-01-10", "Sunday, 10th of January 2027"], ["2027-03-03", "03/03/2027"], ["2027-01-10", "2027-01-10T00:00:00"], ["01/02/2027", "1/2/2027"], ["14:00", "2:00 PM"], ["09:00", "9:00"], ["9 am", "09:00:00"], ["12:15 am", "00:15"],
  ],
  "amounts": [
    [243.75, "243.75"], [49.5, "49.50", "amount"], ["$1,200.00", 1200, "refund_amount"], ["1,250", 1250, "total"], ["1,250", "1,250.00", "price"], ["1.250,00", "1,250.00", "price"], ["1 250,50 €", 1250.5], ["€100", "100 EUR"], ["USD 100", "$100.00".replace("$", "US$")],
    ["1.250.000", 1250000, "amount"], ["0.250", 0.25, "weight"], [2, "2.0", "quantity"], ["-5.00", -5, "balance"], ["12,50", 12.5, "unitPrice"],
  ],
  "currencies": [["usd", "USD", "currency"], ["€", "EUR", "currency"], ["£", "gbp", "currency_code"]],
  "IDs": [["#1042", "1042"], ["1187654321098765999", " 1187654321098765999"], [1e21, "1000000000000000000000"], ["#1042", 1042], ["1042", 1042], ["5F2B9C1E-7A34-4C1D-9E2F-0A1B2C3D4E5F", "5f2b9c1e-7a34-4c1d-9e2f-0a1b2c3d4e5f"], ["5f2b9c1e7a344c1d9e2f0a1b2c3d4e5f", "{5F2B9C1E-7A34-4C1D-9E2F-0A1B2C3D4E5F}"], ["cafe\u0301-12", "caf\u00e9-12"]],
};

const unclear: Record<string, Pair[]> = {
  "phone numbers": [["+447700900123", "07700 900123"], ["+15550991234", "5550991234"], ["+6591234567", "6591234567"], ["+13812345678", "13812345678"]],
  "moments": [
    ["2027-01-10T14:00:00Z", "2027-01-10T14:00:00"], ["2027-01-10T14:00:00Z", "2027-01-10T15:00"], ["2027-01-10T14:00:00", "2027-01-10T14:00:00 CET"], ["2027-01-11", "2027-01-11T00:00:00Z"], ["2027-01-11", "2027-01-11T09:00"],
    ["2027-01-10T23:30:00Z", "2027-01-11"], ["2027-02-01", "01/02/2027"], ["01/02/2027", "02/01/2027"], ["14:00", "2027-01-10T14:00:00Z"], ["2027-01-10T14:00:00.250Z", "2027-01-10T14:00:00Z"], ["14:00Z", "14:00"],
  ],
  "amounts": [["1.250", 1250, "amount"], ["1.250", "1,250", "amount"], ["1,250", 1250, "weight"], ["1,250", 1250, "hours"], ["1.250", 1.25, "amount"], ["1,250", 1.25, "amount"], ["1.250 TND", "1,250 TND", "amount"], ["$100", "100 CAD", "amount"], ["$100", "100 USD", "amount"], ["5%", 5, "amount"]],
  "currencies": [["$", "USD", "currency"], ["¥", "CNY", "currency"], ["can", "CAN", "country"]],
  "IDs": [
    ["ORD-1042", "1042"], ["ORD-1042", 1042], ["ord-1042", "ORD-1042"], ["ORD-1042", "ORD 1042"], ["0123", 123], ["0123", "123"], ["ORD-0042", "ORD-42"], ["1.10", 1.1, "version"], ["1.10", "1.1", "version"], ["cus_a81f", "a81f"],
    ["gid://shopify/Order/1042", "1042"], ["GB29 NWBK 6016 1331", "GB29NWBK60161331"], ["112-1234567-0009", "11212345670009"], ["AB-1234-9", "ab12349"], ["Ada Lovelace", "ada lovelace"], ["José", "Jose"], ["aBcD12", "abcd12"], [1234567890123456800, "1234567890123456789"], ["1187654321098766000", "1187654321098765999"], ["1187654321098766080", "1187654321098765999"], ["2026-1180", "INV-2026-1180"], ["0049", 49, "invoice_number"],
    ["9f8e7d6c5b4a9f8e7d6c5b4a9f8e7d6c5b4a9f8e", "9f8e7d6"], ["9F8E7D6C5B4A9F8E7D6C5B4A9F8E7D6C5B4A9F8E", "9f8e7d6c5b4a"], ["abcdefa7d6c5b4a9f8e7d6c5b4a9f8e7d6c5b4a9", "abcdefa"], ["1234567c5b4a9f8e7d6c5b4a9f8e7d6c5b4a9f8e", 1234567],
    [`sha256:${"9f8e7d6c".repeat(8)}`, "9f8e7d6c9f8e"],
  ],
};

const different: Record<string, Pair[]> = {
  "phone numbers": [["+447700900123", "+447700900124"], ["+447700900123", "+457700900123"], ["+15550991234", "+445550991234"], ["+447700900123", "07700 900124"], ["12-345678", "1-2345678"], ["+447700900123", ""], ["+14155550123", "+1415555012"]],
  "email addresses": [["ana@x.test", "ana@y.test"], ["ana@x.test", "an.a@x.test"], ["a+b@x.test", "a-b@x.test"], ["ana@x.test", "ana@x.test.evil"]],
  "moments": [
    ["2027-01-10T09:00:00Z", "2027-01-10T09:00:00+01:00"], ["2027-01-10T09:00:00-05:00", "2027-01-10T09:00:00-08:00"], ["2027-01-10T14:00:00Z", "2028-01-01T00:00:00Z"], ["2027-01-10T14:00:00", "2027-01-10T15:00:00"], ["2027-01-10T14:00:00Z", "2027-01-12T14:00:00"],
    ["2027-01-10T14:00:00Z", "2027-01-10T14:05:00"], ["2027-01-10T14:00:00Z", 1799589601], ["2027-01-10T14:00:05Z", "2027-01-10T14:00:00Z"],
  ],
  "days and hours": [["2027-01-10", "2027-01-11"], ["2027-01-10", "2027-01-12T09:00:00Z"], ["2027-01-13", "14/01/2027"], ["14:00", "2:00"], ["9:00 am", "9:00 pm"], ["2027-02-30", "2027-03-02"]],
  "amounts": [[243.75, 24375, "amount"], ["12.50", 1250, "amount"], [100, "100.01", "amount"], ["€100", "£100", "amount"], ["100 USD", "100 CAD", "amount"], [5, -5, "amount"], ["1.2500", 12500, "amount"], ["1,2,3", 123, "amount"], [1250, "1.25", "amount"]],
  "currencies": [["USD", "CAD", "currency"], ["€", "GBP", "currency"], ["$", "EUR", "currency"]],
  "IDs": [["ORD-42", "INV-42"], ["ORD-1042", "ORD-1043"], ["42", "42b"], ["12-345", "1-2345"], ["AB-12-349", "AB-1234-9"], ["1-2", "12"], ["112-1234567-0009", "11212345670008"], ["1042", "21042"], ["ORD-21042", "1042"], ["12345678901234567890", "12345678901234567891"], ["1187654321098765999", "1187654321098766001"], ["1187654321098765999", 1187654321098767000],
    ["9f8e7d6c5b4a9f8e7d6c5b4a9f8e7d6c5b4a9f8e", "9f8e7d7"], ["9f8e7d6c5b4a9f8e7d6c5b4a9f8e7d6c5b4a9f8e", "9f8e7d"], ["9f8e7d6c5b4a9f8e7d6c5b4a9f8e7d6c5b4a9f8e", "c5b4a9f8e"], ["9f8e7d6c5b4a9f8e", "9f8e7d6"], ["A-1005-2", "A-1005"], ["tk_9a1f", "a1f"], ["", 0], [null, "null"], [true, "true"], ["C", 1], ["[REDACTED]", "[REDACTED] "], ["Ada", "Ana"]],
};

const run = (result: string, groups: Record<string, Pair[]>) => describe(result, () => {
  it.each(Object.entries(groups))("%s", (_, pairs) => {
    const wrong = pairs.flatMap(([a, b, field]) => [[a, b], [b, a]].map(([x, y]) => ({ x, y, got: compareValues(x, y, [field]).result })))
      .filter(({ got }) => got !== result);
    expect(wrong).toEqual([]);
  });
});

run("same", same);
run("unclear", unclear);
run("different", different);

describe("the description of an unclear pair", () => {
  it("says how each of the two is written, in the order they came in, and repeats neither", () => {
    expect(compareValues("2027-01-10T14:00:00Z", "2027-01-10T14:00")).toEqual({ result: "unclear", first: "a time with its time zone", second: "a time without a time zone that habaki can read" });
    expect(compareValues("2027-01-10T14:00", "2027-01-10T14:00:00Z")).toMatchObject({ first: "a time without a time zone that habaki can read" });
    for (const [a, b, field] of Object.values(unclear).flat()) {
      const found = compareValues(a, b, [field]);
      expect(found.result).toBe("unclear");
      for (const value of [a, b]) if (!["1.250", "01/02/2027", "1.10", "1.1", 1.1, 1.25, "$"].includes(value as string)) expect(JSON.stringify(found)).not.toContain(String(value));
    }
  });
});
