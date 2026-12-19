import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:flutter_bloc/flutter_bloc.dart';

import '../../../../core/theme/theme_controller.dart';
import '../../../core/session/session_bloc.dart';
import '../../auth/domain/mobile_me.dart';

String _orDash(String? v) => v == null || v.isEmpty ? '-' : v;

String _expiryText(DateTime? d) {
  if (d == null) return '-';
  final text = DateFormat('dd/MM/yyyy').format(d);
  return d.isBefore(DateTime.now())
      ? '$text (${'go_profile_expired'.tr()})'
      : text;
}

/// Length of service from the hire date, e.g. "2 ปี 3 เดือน".
String _tenureText(DateTime? hired, {DateTime? now}) {
  if (hired == null) return '-';
  final n = now ?? DateTime.now();
  var months = (n.year - hired.year) * 12 + n.month - hired.month;
  if (n.day < hired.day) months -= 1;
  if (months < 0) return '-';
  final y = months ~/ 12;
  final m = months % 12;
  return 'go_profile_tenure_value'.tr(
    namedArgs: {'years': '$y', 'months': '$m'},
  );
}

/// Driver profile (Stitch "Driver Profile with Back Navigation"). The Go API's `GET /v1/mobile/me` carries the
/// name, e-mail and the driver link only, so licence, hire date and vehicle show a dash until it serves them (see MobileDriver).
class GoProfilePage extends StatelessWidget {
  const GoProfilePage({
    super.key,
    required this.me,
    required this.versionLabel,
  });
  final MobileMe me;
  final String versionLabel;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final t = Theme.of(context).textTheme;
    final name = me.displayName;
    final initial = name.trim().isEmpty
        ? '?'
        : name.trim().characters.first.toUpperCase();
    final driver = me.driver;
    final driverId = me.driver?.legacyDocId.isNotEmpty == true
        ? me.driver!.legacyDocId
        : me.driver?.id;
    return Scaffold(
      appBar: AppBar(
        toolbarHeight: 64,
        backgroundColor: Colors.transparent,
        title: Text(
          'go_profile_title'.tr(),
          style: TextStyle(color: cs.onSurface, fontWeight: FontWeight.w600),
        ),
        actions: [
          ValueListenableBuilder<ThemeMode>(
            valueListenable: ThemeController().themeMode,
            builder: (_, mode, _) => IconButton(
              onPressed: ThemeController().toggleTheme,
              icon: Icon(
                mode == ThemeMode.dark
                    ? Icons.light_mode_outlined
                    : Icons.dark_mode_outlined,
              ),
            ),
          ),
          const SizedBox(width: 8),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 16, 16, 32),
        children: [
          Container(
            padding: const EdgeInsets.all(24),
            decoration: BoxDecoration(
              color: cs.surfaceContainerHigh,
              borderRadius: BorderRadius.circular(8),
            ),
            child: Column(
              children: [
                Container(
                  width: 112,
                  height: 112,
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    color: cs.surfaceContainerHighest,
                    borderRadius: BorderRadius.circular(8),
                    border: Border.all(color: cs.secondary, width: 4),
                  ),
                  child: Text(
                    initial,
                    style: t.displayMedium?.copyWith(
                      color: cs.primary,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
                const SizedBox(height: 16),
                Text(
                  name,
                  textAlign: TextAlign.center,
                  style: t.headlineSmall?.copyWith(fontWeight: FontWeight.w700),
                ),
                if (driverId != null && driverId.isNotEmpty) ...[
                  const SizedBox(height: 8),
                  Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 4,
                    ),
                    decoration: BoxDecoration(
                      color: cs.secondaryContainer,
                      borderRadius: BorderRadius.circular(999),
                    ),
                    child: Text(
                      'ID: $driverId',
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w500,
                        color: cs.onSecondaryContainer,
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(height: 20),
          _InfoCard(
            title: 'go_profile_personal'.tr(),
            icon: Icons.badge_outlined,
            accent: cs.primary,
            rows: [
              (Icons.mail_outline, 'go_profile_email'.tr(), me.email),
              (Icons.person_outline, 'go_profile_name'.tr(), name),
              (
                Icons.featured_play_list_outlined,
                'go_profile_license_no'.tr(),
                _orDash(driver?.licenseNumber),
              ),
              (
                Icons.event_available_outlined,
                'go_profile_license_expiry'.tr(),
                _expiryText(driver?.licenseExpiredDate),
              ),
              (
                Icons.workspace_premium_outlined,
                'go_profile_tenure'.tr(),
                _tenureText(driver?.hireDate),
              ),
            ],
          ),
          const SizedBox(height: 20),
          _InfoCard(
            title: 'go_profile_vehicle'.tr(),
            icon: Icons.local_shipping_outlined,
            accent: cs.secondary,
            rows: [
              (
                Icons.pin_outlined,
                'go_profile_plate'.tr(),
                _orDash(driver?.truckPlate),
              ),
              (
                Icons.category_outlined,
                'go_profile_vehicle_type'.tr(),
                _orDash(driver?.truckModel),
              ),
            ],
          ),
          const SizedBox(height: 32),
          SizedBox(
            height: 48,
            child: OutlinedButton.icon(
              style: OutlinedButton.styleFrom(
                foregroundColor: cs.error,
                side: BorderSide(color: cs.error.withValues(alpha: 0.4)),
                backgroundColor: cs.surfaceContainerHighest,
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(8),
                ),
              ),
              onPressed: () {
                Navigator.of(context).popUntil((r) => r.isFirst);
                context.read<SessionBloc>().add(SessionLogoutRequested());
              },
              icon: const Icon(Icons.logout),
              label: Text('go_profile_logout'.tr()),
            ),
          ),
          const SizedBox(height: 16),
          Text(
            versionLabel,
            textAlign: TextAlign.center,
            style: t.bodySmall?.copyWith(color: cs.outline),
          ),
        ],
      ),
    );
  }
}

class _InfoCard extends StatelessWidget {
  const _InfoCard({
    required this.title,
    required this.icon,
    required this.accent,
    required this.rows,
  });
  final String title;
  final IconData icon;
  final Color accent;
  final List<(IconData, String, String)> rows;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final t = Theme.of(context).textTheme;
    return ClipRRect(
      borderRadius: BorderRadius.circular(8),
      child: Container(
        decoration: BoxDecoration(
          color: cs.surfaceContainer,
          border: Border(left: BorderSide(color: accent, width: 4)),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Container(
              color: cs.surfaceContainerHigh,
              padding: const EdgeInsets.all(16),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  Text(
                    title.toUpperCase(),
                    style: t.titleMedium?.copyWith(
                      color: accent,
                      fontWeight: FontWeight.w600,
                      letterSpacing: 1,
                    ),
                  ),
                  Icon(icon, color: accent),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                children: [
                  for (final (i, r) in rows.indexed) ...[
                    if (i > 0) const SizedBox(height: 20),
                    Row(
                      children: [
                        Container(
                          width: 48,
                          height: 48,
                          decoration: BoxDecoration(
                            color: cs.surfaceContainerHighest,
                            borderRadius: BorderRadius.circular(4),
                          ),
                          child: Icon(r.$1, color: cs.onSurfaceVariant),
                        ),
                        const SizedBox(width: 16),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                r.$2,
                                style: TextStyle(
                                  fontSize: 12,
                                  color: cs.onSurfaceVariant,
                                ),
                              ),
                              Text(
                                r.$3,
                                style: t.titleMedium?.copyWith(
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ],
                    ),
                  ],
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
