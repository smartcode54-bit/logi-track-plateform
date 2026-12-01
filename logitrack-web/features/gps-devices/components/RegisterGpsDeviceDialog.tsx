"use client";

import { useEffect, useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { toast } from "sonner";
import { Loader2, X } from "lucide-react";

import { useLanguage } from "@/context/language";
import { createInvalidHandler } from "@/lib/formInvalidHandler";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { TruckPlateField } from "@/features/tasks/components/TruckPlateField";
import type { TaskTruck } from "@/features/tasks/services/taskService";
import { gpsDeviceFormSchema, type GpsDevice, type GpsDeviceFormValues } from "@/validate/gpsDeviceSchema";
import { registerGpsDevice, updateGpsDevice, type IssuedKey } from "../api/gpsDevices";

interface Props {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    trucks: TaskTruck[];
    /** null = register a new device; a device = edit its label / truck. */
    device: GpsDevice | null;
    /** Called after a new device is registered — the caller shows the key once. */
    onKeyIssued: (issued: IssuedKey) => void;
}

function callableMessage(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}

export function RegisterGpsDeviceDialog({ open, onOpenChange, trucks, device, onKeyIssued }: Props) {
    const { t } = useLanguage();
    const [saving, setSaving] = useState(false);
    const isEdit = device !== null;

    const schema = useMemo(() => gpsDeviceFormSchema(t), [t]);
    const form = useForm<GpsDeviceFormValues>({
        resolver: zodResolver(schema),
        defaultValues: { imei: "", label: "", truckId: "" },
    });

    useEffect(() => {
        if (!open) return;
        form.reset({
            imei: device?.imei ?? "",
            label: device?.label ?? "",
            truckId: device?.truckId ?? "",
        });
    }, [open, device, form]);

    const onValid = async (values: GpsDeviceFormValues) => {
        setSaving(true);
        try {
            const truckId = values.truckId || null;
            if (isEdit) {
                await updateGpsDevice({ imei: values.imei, label: values.label, truckId });
                toast.success(t("gpsDevices.toast.updated"));
                onOpenChange(false);
            } else {
                const issued = await registerGpsDevice({ imei: values.imei, label: values.label, truckId });
                toast.success(t("gpsDevices.toast.registered"));
                onOpenChange(false);
                onKeyIssued(issued);
            }
        } catch (e) {
            toast.error(t("gpsDevices.toast.failed", { message: callableMessage(e) }));
        } finally {
            setSaving(false);
        }
    };

    return (
        <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
            <DialogContent className="sm:max-w-lg">
                <DialogHeader>
                    <DialogTitle>{isEdit ? t("gpsDevices.dialog.editTitle") : t("gpsDevices.dialog.registerTitle")}</DialogTitle>
                    <DialogDescription>{t("gpsDevices.dialog.description")}</DialogDescription>
                </DialogHeader>

                <Form {...form}>
                    <form onSubmit={form.handleSubmit(onValid, createInvalidHandler(form, t))} className="space-y-4">
                        <FormField
                            control={form.control}
                            name="imei"
                            render={({ field }) => (
                                <FormItem>
                                    <FormLabel>{t("gpsDevices.dialog.imei")}</FormLabel>
                                    <FormControl>
                                        <Input {...field} inputMode="numeric" maxLength={15} disabled={isEdit} className="font-mono" />
                                    </FormControl>
                                    <FormDescription>{t("gpsDevices.dialog.imeiHint")}</FormDescription>
                                    <FormMessage />
                                </FormItem>
                            )}
                        />
                        <FormField
                            control={form.control}
                            name="label"
                            render={({ field }) => (
                                <FormItem>
                                    <FormLabel>{t("gpsDevices.dialog.label")}</FormLabel>
                                    <FormControl>
                                        <Input {...field} placeholder={t("gpsDevices.dialog.labelPlaceholder")} />
                                    </FormControl>
                                    <FormMessage />
                                </FormItem>
                            )}
                        />
                        <FormField
                            control={form.control}
                            name="truckId"
                            render={({ field }) => (
                                <div className="space-y-1">
                                    <TruckPlateField
                                        trucks={trucks}
                                        value={field.value || undefined}
                                        licensePlate={field.value === device?.truckId ? device?.truckLicensePlate : undefined}
                                        onSelect={(truck) => field.onChange(truck.id)}
                                    />
                                    {field.value ? (
                                        <Button type="button" variant="ghost" size="sm" onClick={() => field.onChange("")}>
                                            <X className="mr-1 h-3 w-3" />
                                            {t("gpsDevices.dialog.unbindTruck")}
                                        </Button>
                                    ) : (
                                        <p className="text-xs text-muted-foreground">{t("gpsDevices.dialog.noTruckHint")}</p>
                                    )}
                                </div>
                            )}
                        />

                        <DialogFooter>
                            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
                                {t("gpsDevices.dialog.cancel")}
                            </Button>
                            <Button type="submit" disabled={saving}>
                                {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                                {isEdit ? t("gpsDevices.dialog.save") : t("gpsDevices.dialog.register")}
                            </Button>
                        </DialogFooter>
                    </form>
                </Form>
            </DialogContent>
        </Dialog>
    );
}
