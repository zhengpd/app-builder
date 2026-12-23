import { describe, expect, it } from "vite-plus/test";
import { previewExchangeTarget } from "./preview-session.js";

const httpsOrigin = "https://pyef.120.79.205.214.sslip.io";
const httpsExchange = `${httpsOrigin}/__ab/exchange?ticket=t1`;
const httpOrigin = "http://pyef.120.79.205.214.sslip.io";
const httpExchange = `${httpOrigin}/__ab/exchange?ticket=t1`;

describe("previewExchangeTarget", () => {
    it("allows http preview origin on a plain http page for same-origin exchange URLs", () => {
        expect(
            previewExchangeTarget(httpOrigin, httpExchange, "http://app.120.79.205.214.sslip.io"),
        ).toBe(httpExchange);
        expect(previewExchangeTarget(httpsOrigin, httpsExchange, "https://app.example.com")).toBe(
            httpsExchange,
        );
    });

    it("never downgrades an https page to a plain http preview origin", () => {
        expect(
            previewExchangeTarget(httpOrigin, httpExchange, "https://app.example.com"),
        ).toBeNull();
    });

    it("rejects same-origin-with-platform previews and mismatched exchange origins", () => {
        expect(previewExchangeTarget(httpOrigin, httpExchange, httpOrigin)).toBeNull();
        expect(
            previewExchangeTarget(
                httpOrigin,
                "http://other.example.com/__ab/exchange",
                "http://app.120.79.205.214.sslip.io",
            ),
        ).toBeNull();
        expect(
            previewExchangeTarget(
                "http://127.0.0.1:4100",
                "http://127.0.0.1:4100/__ab/exchange?ticket=t1",
                "https://app.example.com",
            ),
        ).toBeNull();
    });
});
