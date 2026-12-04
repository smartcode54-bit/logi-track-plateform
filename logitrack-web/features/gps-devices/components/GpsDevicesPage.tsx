"use client";

/**
 * Security Center → GPS devices over Go (ADR 0033, ADR 0034; Appendix E row `/app/security-center/gps-devices`,
 * `security:manage_gps_devices`): register a tracker, bind it to a truck, issue or rotate its key, disable it. The key
 * comes back once from register / rotate and lives only in the reveal dialog's state.
 */
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Loader2, Plus } from "lucide-react";

import { useLanguage } from "@/context/language";
import { apiErrorText } from "@/lib/apiError";
import { PageHeader } from "@/components/page-header";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { bangkokDateStr } from "@/lib/gpsHistory";
import type { GpsDevice } from "@/validate/gpsDeviceSchema";

import { rotateGpsDeviceKey, updateGpsDevice, useGpsDevices, type IssuedKey } from "../api/gpsDevices";
import { DeviceKeyRevealDialog } from "./DeviceKeyRevealDialog";
import { GpsDeviceTable } from "./GpsDeviceTable";
import { RegisterGpsDeviceDialog } from "./RegisterGpsDeviceDialog";

export function GpsDevicesPage() {
    const { t } = useLanguage();
    const router = useRouter();
    const devices = useGpsDevices();
    // Re-render the stale badges every 30 s without a reload.
    const [now, setNow] = useState(() => Date.now());
    const [dialogOpen, setDialogOpen] = useState(false);
    const [editing, setEditing] = useState<GpsDevice | null>(null);
    const [issued, setIssued] = useState<IssuedKey | null>(null);
    const [rotateTarget, setRotateTarget] = useState<GpsDevice | null>(null);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        const id = window.setInterval(() => setNow(Date.now()), 30_000);
        return () => window.clearInterval(id);
    }, []);

    const openRegister = () => {
        setEditing(null);
        setDialogOpen(true);
    };

    const openEdit = (device: GpsDevice) => {
        setEditing(device);
        setDialogOpen(true);
    };

    const toggleStatus = async (device: GpsDevice) => {
        const next = device.status === "active" ? "disabled" : "active";
        try {
            await updateGpsDevice({ id: device.id, status: next });
            toast.success(t(next === "disabled" ? "gpsDevices.toast.disabled" : "gpsDevices.toast.enabled"));
        } catch (e) {
            toast.error(t("gpsDevices.toast.failed", { message: apiErrorText(e, t) }));
        }
    };

    const confirmRotate = async () => {
        if (!rotateTarget) return;
        setBusy(true);
        try {
            const result = await rotateGpsDeviceKey(rotateTarget);
            setRotateTarget(null);
            setIssued(result);
        } catch (e) {
            toast.error(t("gpsDevices.toast.failed", { message: apiErrorText(e, t) }));
        } finally {
            setBusy(false);
        }
    };

    const list = devices.data ?? [];

    return (
        <div className="space-y-6">
            <PageHeader
                title={t("securityCenter.gpsDevices")}
                description={t("gpsDevices.subtitle")}
                actions={
                    <Button onClick={openRegister}>
                        <Plus className="mr-2 h-4 w-4" />
                        {t("gpsDevices.register")}
                    </Button>
                }
            />

            <Card>
                <CardHeader>
                    <CardTitle>{t("gpsDevices.listTitle")}</CardTitle>
                    <CardDescription>{t("gpsDevices.listHint")}</CardDescription>
                </CardHeader>
                <CardContent>
                    {devices.isPending ? (
                        <div className="flex justify-center py-10">
                            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                        </div>
                    ) : devices.isError ? (
                        <Alert variant="destructive">
                            <AlertDescription>{t("gpsDevices.loadFailed", { message: apiErrorText(devices.error, t) })}</AlertDescription>
                        </Alert>
                    ) : list.length === 0 ? (
                        <p className="py-6 text-sm text-muted-foreground">{t("gpsDevices.empty")}</p>
                    ) : (
                        <GpsDeviceTable
                            devices={list}
                            now={now}
                            onEdit={openEdit}
                            onRotateKey={setRotateTarget}
                            onToggleStatus={toggleStatus}
                            onViewHistory={(d) =>
                                d.truckId && router.push(`/app/gps-history?truck=${encodeURIComponent(d.truckId)}&date=${bangkokDateStr(Date.now())}`)
                            }
                        />
                    )}
                </CardContent>
            </Card>

            <RegisterGpsDeviceDialog open={dialogOpen} onOpenChange={setDialogOpen} device={editing} onKeyIssued={setIssued} />

            <DeviceKeyRevealDialog issued={issued} onClose={() => setIssued(null)} />

            <Dialog open={rotateTarget !== null} onOpenChange={(open) => !open && !busy && setRotateTarget(null)}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>{t("gpsDevices.rotate.title")}</DialogTitle>
                        <DialogDescription>
                            {t("gpsDevices.rotate.description", { device: rotateTarget?.label || rotateTarget?.imei || "" })}
                        </DialogDescription>
                    </DialogHeader>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setRotateTarget(null)} disabled={busy}>
                            {t("gpsDevices.rotate.cancel")}
                        </Button>
                        <Button variant="destructive" onClick={confirmRotate} disabled={busy}>
                            {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                            {t("gpsDevices.rotate.confirm")}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    );
}
