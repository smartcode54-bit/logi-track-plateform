"use client";

import { useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Check, Copy } from "lucide-react";

import { useLanguage } from "@/context/language";
import { Button } from "@/components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import type { IssuedKey } from "../api/gpsDevices";

interface Props {
    /** The key to show; null = closed. The caller must drop it when this closes. */
    issued: IssuedKey | null;
    onClose: () => void;
}

/**
 * Shows a freshly issued device key exactly once. The server keeps only its sha256, so once this
 * closes the key is gone — the only way back is to rotate (ADR 0032).
 */
export function DeviceKeyRevealDialog({ issued, onClose }: Props) {
    const { t } = useLanguage();
    const [copied, setCopied] = useState(false);

    const copy = async () => {
        if (!issued) return;
        try {
            await navigator.clipboard.writeText(issued.key);
            setCopied(true);
            toast.success(t("gpsDevices.key.copied"));
        } catch {
            toast.error(t("gpsDevices.key.copyFailed"));
        }
    };

    return (
        <Dialog
            open={issued !== null}
            onOpenChange={(open) => {
                if (!open) {
                    setCopied(false);
                    onClose();
                }
            }}
        >
            <DialogContent className="sm:max-w-lg">
                <DialogHeader>
                    <DialogTitle>{t("gpsDevices.key.title")}</DialogTitle>
                    <DialogDescription>{t("gpsDevices.key.description", { imei: issued?.imei ?? "" })}</DialogDescription>
                </DialogHeader>

                <div className="space-y-3">
                    <div className="flex items-center gap-2">
                        <code className="flex-1 break-all rounded-md border bg-muted px-3 py-2 font-mono text-sm">{issued?.key}</code>
                        <Button type="button" variant="outline" size="icon" onClick={copy} aria-label={t("gpsDevices.key.copy")}>
                            {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                        </Button>
                    </div>
                    <div className="flex gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                        <span>{t("gpsDevices.key.warning")}</span>
                    </div>
                    <p className="text-sm text-muted-foreground">{t("gpsDevices.key.setupHint")}</p>
                </div>

                <DialogFooter>
                    <Button
                        type="button"
                        onClick={() => {
                            setCopied(false);
                            onClose();
                        }}
                    >
                        {t("gpsDevices.key.done")}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
