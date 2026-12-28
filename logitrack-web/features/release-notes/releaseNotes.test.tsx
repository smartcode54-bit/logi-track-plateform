// /app/release-notes: the release history behind the sidebar's version line. Its newest entry is the version in
// package.json, every line exists in Thai and English, every link names a mapped page by a key of both base
// dictionaries, and the page shows only the links the reader can open.
import React, { useEffect } from "react";
import { screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
    usePathname: () => "/app/release-notes",
    useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
    useSearchParams: () => new URLSearchParams(),
}));

import ReleaseNotesRoute from "@/app/app/release-notes/page";
import { breadcrumbTrail } from "@/components/app-nav";
import { useLanguage } from "@/context/language";
import en from "@/context/locales/en";
import th from "@/context/locales/th";
import { WEB_APP_VERSION } from "@/lib/app-version";
import { routeAllowed, routeFor } from "@/lib/routeCapabilities";
import { fakeWeb, json, makeMe } from "@/test-utils/fakeWeb";
import { renderWithProviders } from "@/test-utils/renderWithProviders";

import { RELEASES } from "./releases";

const semver = (v: string) => v.split(".").map(Number);
function newer(a: string, b: string): boolean {
    const [x, y] = [semver(a), semver(b)];
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
    return false;
}

function Thai({ children }: { children: React.ReactNode }) {
    const { language, setLanguage } = useLanguage();
    useEffect(() => setLanguage("th"), [setLanguage]);
    return language === "th" ? <>{children}</> : null;
}

function renderPage(capabilities: string[], thai = false) {
    const web = fakeWeb();
    web.on("GET", "/api/go/v1/me", () => json(200, { data: makeMe({ capabilities }) }));
    const page = <ReleaseNotesRoute />;
    return renderWithProviders(thai ? <Thai>{page}</Thai> : page);
}

describe("RELEASES", () => {
    it("starts with the version in package.json, so the sidebar line and the page agree", () => {
        expect(RELEASES[0]?.version).toBe(WEB_APP_VERSION);
    });

    it("lists each version once, newest first, with a calendar date", () => {
        for (const [i, release] of RELEASES.entries()) {
            expect(release.version).toMatch(/^\d+\.\d+\.\d+$/);
            expect(release.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
            if (i > 0) expect(newer(RELEASES[i - 1].version, release.version)).toBe(true);
        }
    });

    it("has every line in Thai and English, and links to mapped pages by keys of both dictionaries", () => {
        for (const release of RELEASES) {
            for (const text of [release.title, release.areas, ...release.items]) {
                expect(text.th.trim()).not.toBe("");
                expect(text.en.trim()).not.toBe("");
            }
            for (const link of release.links) {
                expect(routeFor(link.href), link.href).toBeDefined();
                expect(en[link.labelKey], link.labelKey).toBeTruthy();
                expect(th[link.labelKey], link.labelKey).toBeTruthy();
            }
        }
    });
});

describe("/app/release-notes", () => {
    it("is open to every signed-in principal and has its own crumb", () => {
        expect(routeAllowed([], "/app/release-notes")).toBe(true);
        expect(breadcrumbTrail("/app/release-notes").crumbs).toEqual([{ labelKey: "nav.releaseNotes", href: "/app/release-notes" }]);
    });

    it("shows the current version and the newest release first, in Thai", async () => {
        renderPage([], true);
        expect(await screen.findByRole("heading", { level: 1, name: "ประวัติอัปเดต" })).toBeInTheDocument();
        expect(screen.getByText(`v${WEB_APP_VERSION}`, { selector: "strong" })).toBeInTheDocument();
        const newest = screen.getAllByRole("article")[0];
        expect(within(newest).getByRole("heading", { level: 2, name: RELEASES[0].title.th })).toBeInTheDocument();
        expect(within(newest).getByText("ล่าสุด")).toBeInTheDocument();
    });

    it("opens page links in a new tab and hides the ones the reader cannot open", async () => {
        renderPage(["fleet:view_gps_history"]);
        // The open dashboard shows at once; the others wait for the reader's capabilities (`['me']`).
        await screen.findByRole("link", { name: /GPS route history/ });
        const links = within(screen.getByRole("navigation", { name: "Pages in this version" })).getAllByRole("link");
        const hrefs = links.map((a) => a.getAttribute("href"));
        expect(hrefs).toContain("/app/dashboard");
        expect(hrefs).toContain("/app/gps-history");
        expect(hrefs).not.toContain("/app/accounting/pnl");
        for (const a of links) {
            expect(a).toHaveAttribute("target", "_blank");
            expect(a).toHaveAttribute("rel", "noopener noreferrer");
        }
    });
});
