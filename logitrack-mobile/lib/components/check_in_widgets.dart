import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';

/// Compact circular driver avatar shown in the Check-In TopAppBar.
class CheckInDriverAvatar extends StatelessWidget {
  const CheckInDriverAvatar({
    super.key,
    this.photoUrl,
    this.driverName,
  });

  final String? photoUrl;
  final String? driverName;

  String _initials(String? name) {
    final trimmed = (name ?? '').trim();
    if (trimmed.isEmpty) return '';
    final parts = trimmed.split(RegExp(r'\s+'));
    if (parts.length == 1) return parts.first.characters.take(2).toString().toUpperCase();
    return '${parts.first.characters.take(1)}${parts.last.characters.take(1)}'.toUpperCase();
  }

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final url = (photoUrl ?? '').trim();
    final initials = _initials(driverName);

    return Container(
      width: 40,
      height: 40,
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        color: cs.surfaceContainerHighest,
        border: Border.all(color: cs.outlineVariant),
      ),
      clipBehavior: Clip.antiAlias,
      child: url.isNotEmpty
          ? Image.network(
              url,
              fit: BoxFit.cover,
              errorBuilder: (_, _, _) => _fallback(cs, initials),
            )
          : _fallback(cs, initials),
    );
  }

  Widget _fallback(ColorScheme cs, String initials) {
    if (initials.isNotEmpty) {
      return Center(
        child: Text(
          initials,
          style: TextStyle(
            fontSize: 13,
            fontWeight: FontWeight.w700,
            color: cs.primary,
          ),
        ),
      );
    }
    return Icon(Icons.person, size: 22, color: cs.onSurfaceVariant);
  }
}

/// Optional secondary detail line inside [CheckInTripSummaryCard].
class CheckInSummaryDetail {
  const CheckInSummaryDetail({
    required this.icon,
    required this.label,
    required this.value,
  });

  final IconData icon;
  final String label;
  final String value;
}

/// Trip Summary Card matching Stitch Check-In (Multi-Photo) design:
/// `surfaceContainer` card with a 4dp left primary accent bar, TASK ID + ACTIVE badge,
/// Source location highlight, and optional secondary trip details.
class CheckInTripSummaryCard extends StatelessWidget {
  const CheckInTripSummaryCard({
    super.key,
    required this.taskDisplayId,
    required this.sourceName,
    this.statusLabel,
    this.details = const [],
  });

  final String taskDisplayId;
  final String sourceName;
  final String? statusLabel;
  final List<CheckInSummaryDetail> details;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;

    return ClipRRect(
      borderRadius: BorderRadius.circular(12),
      child: Container(
        color: cs.surfaceContainer,
        child: IntrinsicHeight(
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Container(width: 4, color: cs.primary),
              Expanded(
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        crossAxisAlignment: CrossAxisAlignment.center,
                        children: [
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  'checkin_task_id_label'.tr(),
                                  style: tt.labelSmall?.copyWith(
                                    color: cs.onSurfaceVariant,
                                    letterSpacing: 0.8,
                                    fontWeight: FontWeight.w500,
                                  ),
                                ),
                                Text(
                                  taskDisplayId,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: tt.titleMedium?.copyWith(
                                    color: cs.onSurface,
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                              ],
                            ),
                          ),
                          const SizedBox(width: 8),
                          Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 8,
                              vertical: 3,
                            ),
                            decoration: BoxDecoration(
                              color: cs.secondaryContainer,
                              borderRadius: BorderRadius.circular(6),
                            ),
                            child: Text(
                              statusLabel ?? 'checkin_status_active'.tr(),
                              style: tt.labelSmall?.copyWith(
                                color: cs.onSecondaryContainer,
                                fontWeight: FontWeight.w700,
                                letterSpacing: 0.5,
                              ),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 6),
                      Row(
                        crossAxisAlignment: CrossAxisAlignment.center,
                        children: [
                          Icon(Icons.location_on, size: 18, color: cs.primary),
                          const SizedBox(width: 6),
                          Expanded(
                            child: Text.rich(
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              TextSpan(
                                children: [
                                  TextSpan(
                                    text: '${'checkin_source_label'.tr()}: ',
                                    style: tt.labelMedium?.copyWith(
                                      color: cs.onSurfaceVariant,
                                    ),
                                  ),
                                  TextSpan(
                                    text: sourceName,
                                    style: tt.bodyMedium?.copyWith(
                                      color: cs.onSurface,
                                      fontWeight: FontWeight.w600,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ],
                      ),
                      if (details.isNotEmpty) ...[
                        Padding(
                          padding: const EdgeInsets.symmetric(vertical: 6),
                          child: Divider(
                            height: 1,
                            color: cs.outlineVariant.withValues(alpha: 0.4),
                          ),
                        ),
                        Wrap(
                          spacing: 12,
                          runSpacing: 4,
                          children: [
                            for (final d in details)
                              Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Icon(
                                    d.icon,
                                    size: 14,
                                    color: cs.onSurfaceVariant,
                                  ),
                                  const SizedBox(width: 4),
                                  Flexible(
                                    child: Text.rich(
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      TextSpan(
                                        style: tt.labelSmall?.copyWith(
                                          color: cs.onSurface,
                                        ),
                                        children: [
                                          TextSpan(
                                            text: '${d.label}: ',
                                            style: TextStyle(
                                              color: cs.onSurfaceVariant,
                                              fontWeight: FontWeight.w500,
                                            ),
                                          ),
                                          TextSpan(
                                            text: d.value,
                                            style: const TextStyle(
                                              fontWeight: FontWeight.w600,
                                            ),
                                          ),
                                        ],
                                      ),
                                    ),
                                  ),
                                ],
                              ),
                          ],
                        ),
                      ],
                    ],
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Data model for a single slot in [CheckInPhotosSection].
class CheckInPhotoSlotData {
  const CheckInPhotoSlotData({
    required this.icon,
    required this.title,
    required this.subtitle,
    required this.bytes,
    required this.onTap,
  });

  final IconData icon;
  final String title;
  final String subtitle;
  final Uint8List? bytes;
  final VoidCallback? onTap;
}

/// Multi-photo 2-column grid + shared GPS metadata bar + lighting caption,
/// matching the Stitch Check-In (Multi-Photo) screen.
class CheckInPhotosSection extends StatelessWidget {
  const CheckInPhotosSection({
    super.key,
    required this.entranceSlot,
    required this.customerAppSlot,
    this.latitude,
    this.longitude,
    this.gpsLoading = false,
    this.onRetryGps,
  });

  final CheckInPhotoSlotData entranceSlot;
  final CheckInPhotoSlotData customerAppSlot;
  final double? latitude;
  final double? longitude;
  final bool gpsLoading;
  final VoidCallback? onRetryGps;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    final doneCount =
        (entranceSlot.bytes != null ? 1 : 0) +
        (customerAppSlot.bytes != null ? 1 : 0);
    final allDone = doneCount == 2;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          mainAxisAlignment: MainAxisAlignment.spaceBetween,
          children: [
            Text(
              'checkin_photos_title'.tr(),
              style: tt.titleMedium?.copyWith(
                color: cs.onSurface,
                fontWeight: FontWeight.w600,
              ),
            ),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
              decoration: BoxDecoration(
                color: allDone
                    ? cs.secondaryContainer
                    : cs.surfaceContainerHighest,
                borderRadius: BorderRadius.circular(999),
              ),
              child: Text(
                'checkin_photos_progress'.tr(
                  namedArgs: {'done': '$doneCount', 'total': '2'},
                ),
                style: tt.labelMedium?.copyWith(
                  color: allDone ? cs.onSecondaryContainer : cs.primary,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
          ],
        ),
        const SizedBox(height: 8),
        Row(
          children: [
            Expanded(child: _PhotoSlotTile(slot: entranceSlot)),
            const SizedBox(width: 10),
            Expanded(child: _PhotoSlotTile(slot: customerAppSlot)),
          ],
        ),
        const SizedBox(height: 8),
        CheckInGpsMetadataBar(
          latitude: latitude,
          longitude: longitude,
          loading: gpsLoading,
          onRetry: onRetryGps,
        ),
        const SizedBox(height: 4),
        Text(
          'checkin_photos_hint'.tr(),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: tt.labelSmall?.copyWith(
            color: cs.onSurfaceVariant,
            fontStyle: FontStyle.italic,
          ),
        ),
      ],
    );
  }
}

class _PhotoSlotTile extends StatelessWidget {
  const _PhotoSlotTile({required this.slot});

  final CheckInPhotoSlotData slot;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    final hasPhoto = slot.bytes != null;

    return AspectRatio(
      aspectRatio: 1.45,
      child: Material(
        color: Colors.transparent,
        child: InkWell(
          onTap: slot.onTap,
          borderRadius: BorderRadius.circular(12),
          child: hasPhoto
              ? _buildFilledSlot(cs, tt)
              : _buildEmptySlot(cs, tt),
        ),
      ),
    );
  }

  Widget _buildEmptySlot(ColorScheme cs, TextTheme tt) {
    return CustomPaint(
      painter: _DashedRRectPainter(
        color: cs.outlineVariant,
        strokeWidth: 2,
        radius: 12,
        dashLength: 6,
        gapLength: 4,
      ),
      child: Container(
        decoration: BoxDecoration(
          color: cs.surfaceContainerLow,
          borderRadius: BorderRadius.circular(12),
        ),
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            Icon(slot.icon, size: 24, color: cs.onSurfaceVariant),
            const SizedBox(height: 4),
            Text(
              slot.title,
              textAlign: TextAlign.center,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: tt.labelMedium?.copyWith(
                color: cs.onSurface,
                fontWeight: FontWeight.w700,
              ),
            ),
            const SizedBox(height: 2),
            Text(
              slot.subtitle,
              textAlign: TextAlign.center,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: tt.labelSmall?.copyWith(
                fontSize: 10,
                height: 1.2,
                color: cs.onSurfaceVariant.withValues(alpha: 0.75),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildFilledSlot(ColorScheme cs, TextTheme tt) {
    return Container(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: cs.secondary, width: 2),
      ),
      clipBehavior: Clip.antiAlias,
      child: Stack(
        fit: StackFit.expand,
        children: [
          Image.memory(slot.bytes!, fit: BoxFit.cover),
          Positioned(
            top: 8,
            right: 8,
            child: Container(
              padding: const EdgeInsets.all(2),
              decoration: BoxDecoration(
                color: Colors.black.withValues(alpha: 0.65),
                shape: BoxShape.circle,
              ),
              child: Icon(Icons.check_circle, size: 20, color: cs.secondary),
            ),
          ),
          Positioned(
            left: 0,
            right: 0,
            bottom: 0,
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
              decoration: BoxDecoration(
                gradient: LinearGradient(
                  begin: Alignment.bottomCenter,
                  end: Alignment.topCenter,
                  colors: [
                    Colors.black.withValues(alpha: 0.82),
                    Colors.black.withValues(alpha: 0.0),
                  ],
                ),
              ),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    slot.title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    textAlign: TextAlign.center,
                    style: tt.labelSmall?.copyWith(
                      color: Colors.white,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                  Text(
                    'checkin_tap_to_retake'.tr(),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    textAlign: TextAlign.center,
                    style: tt.labelSmall?.copyWith(
                      fontSize: 10,
                      color: Colors.white70,
                    ),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// Shared GPS coordinates & verification status strip.
class CheckInGpsMetadataBar extends StatelessWidget {
  const CheckInGpsMetadataBar({
    super.key,
    this.latitude,
    this.longitude,
    this.loading = false,
    this.onRetry,
  });

  final double? latitude;
  final double? longitude;
  final bool loading;
  final VoidCallback? onRetry;

  String _formatCoord(double lat, double lng) {
    final latDir = lat >= 0 ? 'N' : 'S';
    final lngDir = lng >= 0 ? 'E' : 'W';
    return '${lat.abs().toStringAsFixed(4)}° $latDir, ${lng.abs().toStringAsFixed(4)}° $lngDir';
  }

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    final verified = latitude != null && longitude != null;

    return InkWell(
      onTap: (!verified && !loading) ? onRetry : null,
      borderRadius: BorderRadius.circular(8),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
        decoration: BoxDecoration(
          color: cs.surfaceContainerLow.withValues(alpha: 0.7),
          borderRadius: BorderRadius.circular(8),
          border: Border.all(
            color: cs.outlineVariant.withValues(alpha: 0.35),
          ),
        ),
        child: Row(
          children: [
            Icon(Icons.location_searching, size: 16, color: cs.primary),
            const SizedBox(width: 6),
            Expanded(
              child: Text(
                verified
                    ? _formatCoord(latitude!, longitude!)
                    : (loading
                          ? 'checkin_gps_locating'.tr()
                          : 'checkin_gps_unavailable'.tr()),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: tt.labelMedium?.copyWith(
                  color: cs.onSurfaceVariant,
                ),
              ),
            ),
            const SizedBox(width: 8),
            if (loading)
              SizedBox(
                width: 14,
                height: 14,
                child: CircularProgressIndicator(
                  strokeWidth: 2,
                  color: cs.primary,
                ),
              )
            else
              Text(
                verified
                    ? 'checkin_gps_verified'.tr()
                    : 'checkin_gps_retry'.tr(),
                style: tt.labelMedium?.copyWith(
                  color: verified ? cs.secondary : cs.primary,
                  fontWeight: FontWeight.w700,
                ),
              ),
          ],
        ),
      ),
    );
  }
}

/// Compact single-row Helper / Trainee selector card placed right after the Truck picker.
class CheckInHelperField extends StatelessWidget {
  const CheckInHelperField({
    super.key,
    required this.selectedNames,
    required this.onSelectTap,
    this.onClear,
    this.enabled = true,
  });

  final List<String> selectedNames;
  final VoidCallback? onSelectTap;
  final VoidCallback? onClear;
  final bool enabled;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    final hasSelection = selectedNames.isNotEmpty;

    return Material(
      color: cs.surfaceContainer,
      borderRadius: BorderRadius.circular(12),
      child: InkWell(
        onTap: enabled ? onSelectTap : null,
        borderRadius: BorderRadius.circular(12),
        child: Container(
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(12),
            border: Border.all(
              color: cs.outlineVariant.withValues(alpha: 0.4),
            ),
          ),
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
          child: Row(
            children: [
              Icon(Icons.group_add_outlined, size: 18, color: cs.primary),
              const SizedBox(width: 8),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      'helper_section_title'.tr(),
                      style: tt.labelMedium?.copyWith(
                        color: cs.onSurface,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    Text(
                      hasSelection
                          ? selectedNames.join(', ')
                          : 'helper_none_selected'.tr(),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: tt.labelSmall?.copyWith(
                        color: hasSelection ? cs.secondary : cs.onSurfaceVariant,
                      ),
                    ),
                  ],
                ),
              ),
              if (hasSelection && onClear != null)
                IconButton(
                  visualDensity: VisualDensity.compact,
                  icon: Icon(Icons.close, size: 16, color: cs.onSurfaceVariant),
                  onPressed: enabled ? onClear : null,
                ),
              TextButton.icon(
                style: TextButton.styleFrom(
                  visualDensity: VisualDensity.compact,
                  padding: const EdgeInsets.symmetric(horizontal: 8),
                ),
                icon: const Icon(Icons.person_add_outlined, size: 16),
                label: Text('helper_select'.tr()),
                onPressed: enabled ? onSelectTap : null,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Arrival confirmation checkbox container matching Stitch design.
class CheckInArrivalConfirmationCard extends StatelessWidget {
  const CheckInArrivalConfirmationCard({
    super.key,
    required this.value,
    required this.onChanged,
    this.enabled = true,
  });

  final bool value;
  final ValueChanged<bool> onChanged;
  final bool enabled;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;

    return Material(
      color: cs.surfaceContainerHigh,
      borderRadius: BorderRadius.circular(12),
      child: InkWell(
        onTap: enabled ? () => onChanged(!value) : null,
        borderRadius: BorderRadius.circular(12),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.center,
            children: [
              SizedBox(
                width: 24,
                height: 24,
                child: Checkbox(
                  value: value,
                  onChanged: enabled ? (v) => onChanged(v ?? false) : null,
                  activeColor: cs.primary,
                  checkColor: cs.onPrimary,
                  side: BorderSide(color: cs.outlineVariant, width: 1.5),
                  materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  'checkin_arrival_confirm_label'.tr(),
                  style: tt.bodySmall?.copyWith(
                    color: cs.onSurface,
                    height: 1.3,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Primary CTA button matching Stitch Check-In:
/// full-width 48dp height, `secondary` background + `onSecondary` foreground when ready,
/// muted `surfaceContainerHighest` when disabled until requirements are met.
class CheckInConfirmButton extends StatelessWidget {
  const CheckInConfirmButton({
    super.key,
    required this.enabled,
    required this.submitting,
    required this.onPressed,
    this.label,
  });

  final bool enabled;
  final bool submitting;
  final VoidCallback? onPressed;
  final String? label;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    final isReady = enabled && !submitting && onPressed != null;

    return SizedBox(
      width: double.infinity,
      height: 48,
      child: ElevatedButton(
        onPressed: isReady ? onPressed : null,
        style: ElevatedButton.styleFrom(
          backgroundColor: cs.secondary,
          foregroundColor: cs.onSecondary,
          disabledBackgroundColor: cs.surfaceContainerHighest,
          disabledForegroundColor: cs.onSurfaceVariant,
          elevation: 0,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(12),
            side: BorderSide(
              color: isReady ? cs.secondary : cs.outlineVariant,
            ),
          ),
        ),
        child: submitting
            ? Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  SizedBox(
                    width: 18,
                    height: 18,
                    child: CircularProgressIndicator(
                      strokeWidth: 2,
                      color: cs.onSurfaceVariant,
                    ),
                  ),
                  const SizedBox(width: 10),
                  Text(
                    'checkin_processing'.tr(),
                    style: tt.titleMedium?.copyWith(
                      color: cs.onSurfaceVariant,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ],
              )
            : Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  Flexible(
                    child: Text(
                      label ?? 'checkin_confirm_start_loading'.tr(),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: tt.titleMedium?.copyWith(
                        color: isReady ? cs.onSecondary : cs.onSurfaceVariant,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                  const SizedBox(width: 6),
                  Icon(
                    Icons.chevron_right,
                    size: 22,
                    color: isReady ? cs.onSecondary : cs.onSurfaceVariant,
                  ),
                ],
              ),
      ),
    );
  }
}

/// Shows a themed validation or error modal dialog on the Check-In screen
/// so missing fields or API errors are clearly surfaced without shifting the 1-screen layout.
Future<void> showCheckInValidationModal({
  required BuildContext context,
  required List<String> messages,
  String? title,
  bool isError = false,
}) {
  final cs = Theme.of(context).colorScheme;
  final tt = Theme.of(context).textTheme;
  final accent = isError ? cs.error : cs.tertiary;
  final heading = title ?? (isError ? 'error'.tr() : 'checkin_validation_title'.tr());

  return showDialog<void>(
    context: context,
    builder: (ctx) => AlertDialog(
      backgroundColor: cs.surfaceContainerHigh,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: cs.outlineVariant.withValues(alpha: 0.6)),
      ),
      title: Row(
        children: [
          Icon(
            isError ? Icons.error_outline : Icons.warning_amber_rounded,
            color: accent,
            size: 24,
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Text(
              heading,
              style: tt.titleMedium?.copyWith(
                color: cs.onSurface,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
        ],
      ),
      content: isError && messages.length == 1
          ? Text(
              messages.first,
              style: tt.bodyMedium?.copyWith(color: cs.onSurface),
            )
          : Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                if (!isError) ...[
                  Text(
                    'checkin_validation_missing_header'.tr(),
                    style: tt.bodySmall?.copyWith(
                      color: cs.onSurfaceVariant,
                      fontWeight: FontWeight.w500,
                    ),
                  ),
                  const SizedBox(height: 10),
                ],
                for (int i = 0; i < messages.length; i++) ...[
                  if (i > 0) const SizedBox(height: 8),
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Padding(
                        padding: const EdgeInsets.only(top: 6),
                        child: Container(
                          width: 6,
                          height: 6,
                          decoration: BoxDecoration(
                            color: accent,
                            shape: BoxShape.circle,
                          ),
                        ),
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: Text(
                          messages[i],
                          style: tt.bodyMedium?.copyWith(color: cs.onSurface),
                        ),
                      ),
                    ],
                  ),
                ],
              ],
            ),
      actions: [
        SizedBox(
          width: double.infinity,
          child: FilledButton(
            onPressed: () => Navigator.of(ctx).pop(),
            style: FilledButton.styleFrom(
              backgroundColor: cs.primary,
              foregroundColor: cs.onPrimary,
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(10),
              ),
            ),
            child: Text('ok'.tr()),
          ),
        ),
      ],
    ),
  );
}

class _DashedRRectPainter extends CustomPainter {
  _DashedRRectPainter({
    required this.color,
    required this.strokeWidth,
    required this.radius,
    required this.dashLength,
    required this.gapLength,
  });

  final Color color;
  final double strokeWidth;
  final double radius;
  final double dashLength;
  final double gapLength;

  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()
      ..color = color
      ..strokeWidth = strokeWidth
      ..style = PaintingStyle.stroke;

    final rrect = RRect.fromRectAndRadius(
      Offset.zero & size,
      Radius.circular(radius),
    ).deflate(strokeWidth / 2);

    final path = ui.Path()..addRRect(rrect);
    for (final metric in path.computeMetrics()) {
      double distance = 0;
      while (distance < metric.length) {
        final next = (distance + dashLength).clamp(0.0, metric.length);
        canvas.drawPath(metric.extractPath(distance, next), paint);
        distance += dashLength + gapLength;
      }
    }
  }

  @override
  bool shouldRepaint(covariant _DashedRRectPainter oldDelegate) {
    return oldDelegate.color != color ||
        oldDelegate.strokeWidth != strokeWidth ||
        oldDelegate.radius != radius ||
        oldDelegate.dashLength != dashLength ||
        oldDelegate.gapLength != gapLength;
  }
}
