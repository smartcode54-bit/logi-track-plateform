"use client";

/**
 * `/app/release-notes`: what each version added, newest first, opened from the version line at the foot of the sidebar.
 * Open to every console principal (`"/app/release-notes": []` in the Go route map). The notes are
 * `RELEASES` (../releases.ts); a release's page links open in a new tab and show only when the reader may open them.
 */
import { ExternalLink } from "lucide-react";

import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { useLanguage } from "@/context/language";
import type { MeDTO } from "@/features/auth/api/me";
import { useMe } from "@/features/auth/api/useMe";
import { WEB_APP_VERSION } from "@/lib/app-version";
import { routeAllowed } from "@/lib/routeCapabilities";

import { RELEASES, type Release } from "../releases";

const NO_CAPABILITIES: readonly string[] = [];
const selectCapabilities = (me: MeDTO | null) => me?.capabilities ?? NO_CAPABILITIES;

function releaseDate(date: string, language: string): string {
    // A calendar date: format it in UTC so no time zone moves it to the day before.
    return new Intl.DateTimeFormat(language === "th" ? "th-TH" : "en-GB", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(`${date}T00:00:00Z`));
}

function ReleaseEntry({ release, latest, capabilities }: { release: Release; latest: boolean; capabilities: readonly string[] }) {
    const { t, language } = useLanguage();
    const lang = language === "th" ? "th" : "en";
    const headingId = `release-${release.version}`;
    const links = release.links.filter((link) => routeAllowed(capabilities, link.href));

    return (
        <article aria-labelledby={headingId} className="grid gap-4 border-t py-6 first:border-t-0 first:pt-0 md:grid-cols-[8rem_1fr] md:gap-6">
            <div className="flex flex-row flex-wrap items-center gap-2 md:flex-col md:items-start">
                <p className="text-base font-semibold">v{release.version}</p>
                {latest ? <Badge variant="secondary">{t("releaseNotes.latest")}</Badge> : null}
                <p className="text-xs text-muted-foreground">{releaseDate(release.date, language)}</p>
            </div>
            <div className="flex min-w-0 flex-col gap-3">
                <h2 id={headingId} className="text-base font-semibold">
                    {release.title[lang]}
                </h2>
                <ul className="list-disc space-y-1.5 pl-5 text-sm leading-relaxed">
                    {release.items.map((item) => (
                        <li key={item.en}>{item[lang]}</li>
                    ))}
                </ul>
                <p className="text-sm text-muted-foreground">
                    {t("releaseNotes.areas")} {release.areas[lang]}
                </p>
                {links.length > 0 ? (
                    <nav aria-label={t("releaseNotes.links")}>
                        <ul className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
                            {links.map((link) => (
                                <li key={link.href}>
                                    <a
                                        href={link.href}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-4 max-md:min-h-11"
                                    >
                                        {t(link.labelKey)}
                                        <ExternalLink className="size-3.5 shrink-0" aria-hidden />
                                        <span className="sr-only">{t("releaseNotes.newTab")}</span>
                                    </a>
                                </li>
                            ))}
                        </ul>
                    </nav>
                ) : null}
            </div>
        </article>
    );
}

export function ReleaseNotesPage() {
    const { t } = useLanguage();
    const { data: capabilities = NO_CAPABILITIES } = useMe(selectCapabilities);

    return (
        <div className="flex w-full max-w-4xl flex-col gap-section">
            <PageHeader
                title={t("nav.releaseNotes")}
                description={
                    <>
                        <span className="block">{t("releaseNotes.description")}</span>
                        <span className="mt-1 block text-foreground">
                            {t("releaseNotes.currentVersion")} <strong>v{WEB_APP_VERSION}</strong>
                        </span>
                    </>
                }
            />
            <div>
                {RELEASES.map((release, index) => (
                    <ReleaseEntry key={release.version} release={release} latest={index === 0} capabilities={capabilities} />
                ))}
            </div>
        </div>
    );
}
