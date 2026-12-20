import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:flutter_bloc/flutter_bloc.dart';

import '../../../../core/route_observer.dart';
import '../../../../core/theme/theme_controller.dart';
import '../../../app/go_services.dart';
import '../../../app/go_unavailable_page.dart';
import '../../../core/error_text.dart';
import '../../../core/session/session_bloc.dart';
import '../../auth/domain/mobile_me.dart';
import '../../check_in/presentation/go_check_in_page.dart';
import '../../profile/presentation/go_profile_page.dart';
import '../../delivery/presentation/go_delivery_page.dart';
import '../../loading/presentation/go_loading_page.dart';
import '../../trips/domain/mobile_trip.dart';
import '../domain/driver_task.dart';
import '../domain/queue_gate.dart';
import 'task_list_bloc.dart';

/// The gotest home (spec mobile-go-core-loop R10, R11, R14, R16): the driver's queue and the next step of each job;
/// the tabs and menus not yet on the Go API show the GO-TEST notice.
class GoHomePage extends StatefulWidget {
  const GoHomePage({
    super.key,
    required this.services,
    required this.driverName,
    this.me,
  });
  final GoServices services;
  final String driverName;
  final MobileMe? me;

  @override
  State<GoHomePage> createState() => _GoHomePageState();
}

class _GoHomePageState extends State<GoHomePage>
    with WidgetsBindingObserver, RouteAware {
  late final TaskListBloc _bloc = TaskListBloc(
    tasks: widget.services.tasks,
    trips: widget.services.trips,
  )..add(TaskListRefreshed());
  int _tab = 0;
  bool _routeVisible = true;
  bool _foreground = true;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _syncPolling();
    widget.services.heartbeat.pulse();
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final route = ModalRoute.of(context);
    if (route != null) routeObserver.subscribe(this, route);
  }

  @override
  void dispose() {
    routeObserver.unsubscribe(this);
    WidgetsBinding.instance.removeObserver(this);
    _bloc.close();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    final fg = state == AppLifecycleState.resumed;
    if (fg && !_foreground) {
      _bloc.add(TaskListRefreshed());
      widget.services.heartbeat.pulse();
      widget.services.checkVersion(context);
    }
    _foreground = fg;
    _syncPolling();
  }

  // RouteAware: Home covered by another page (check-in, loading, ...) stops polling; back on top refreshes.
  @override
  void didPushNext() {
    _routeVisible = false;
    _syncPolling();
  }

  @override
  void didPopNext() {
    _routeVisible = true;
    _bloc.add(TaskListRefreshed());
    _syncPolling();
  }

  void _syncPolling() {
    final visible = _routeVisible && _foreground && _tab == 0;
    _bloc.add(visible ? TaskListPollingStarted() : TaskListPollingStopped());
  }

  Future<void> _open(Widget page) async {
    await Navigator.of(
      context,
    ).push(MaterialPageRoute<Object?>(builder: (_) => page));
    widget.services.heartbeat.pulse();
  }

  Future<void> _deliver(String tripNo) async {
    final trip = await widget.services.trips.byNumber(tripNo);
    if (!mounted) return;
    if (trip == null || !trip.inTransit) {
      _bloc.add(TaskListRefreshed());
      return;
    }
    await _open(
      GoDeliveryPage(
        trip: trip,
        uploads: widget.services.uploads,
        trips: widget.services.trips,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final s = widget.services;
    final cs = Theme.of(context).colorScheme;
    final activeNavColor = Theme.of(context).brightness == Brightness.dark
        ? cs.secondary
        : cs.primary;
    return BlocProvider.value(
      value: _bloc,
      child: Scaffold(
        appBar: _HomeAppBar(driverName: widget.driverName),
          drawer: _Drawer(
            versionLabel: s.versionLabel,
            onProfile: widget.me == null
                ? null
                : () => _open(
                    GoProfilePage(me: widget.me!, versionLabel: s.versionLabel),
                  ),
          ),
          body: _tab == 0
              ? _TaskList(
                  driverName: widget.driverName,
                  versionLabel: s.versionLabel,
                  onCheckIn: _checkIn,
                  onLoad: _load,
                  onDeliver: _deliver,
                  onResume: _resume,
                )
              : const GoUnavailableNotice(),
          bottomNavigationBar: DecoratedBox(
            decoration: BoxDecoration(
              border: Border(
                top: BorderSide(
                  color: Theme.of(context).colorScheme.outlineVariant,
                ),
              ),
            ),
            child: NavigationBarTheme(
              data: NavigationBarThemeData(
                backgroundColor: cs.surfaceContainerLow,
                surfaceTintColor: Colors.transparent,
                indicatorColor: activeNavColor.withValues(alpha: 0.16),
                indicatorShape: const StadiumBorder(),
                iconTheme: WidgetStateProperty.resolveWith(
                  (st) => IconThemeData(
                    color: st.contains(WidgetState.selected)
                        ? activeNavColor
                        : cs.onSurfaceVariant,
                  ),
                ),
                labelTextStyle: WidgetStateProperty.resolveWith(
                  (st) => TextStyle(
                    fontSize: 12,
                    fontWeight: st.contains(WidgetState.selected)
                        ? FontWeight.w600
                        : FontWeight.w500,
                    color: st.contains(WidgetState.selected)
                        ? activeNavColor
                        : cs.onSurfaceVariant,
                  ),
                ),
              ),
              child: NavigationBar(
                selectedIndex: _tab,
                onDestinationSelected: (i) {
                  setState(() => _tab = i);
                  _syncPolling();
                },
                destinations: [
                  NavigationDestination(
                    icon: const Icon(Icons.home_outlined),
                    label: 'nav_home'.tr(),
                  ),
                  NavigationDestination(
                    icon: const Icon(Icons.local_shipping_outlined),
                    label: 'nav_vehicle'.tr(),
                  ),
                  NavigationDestination(
                    icon: const Icon(Icons.chat_bubble_outline),
                    label: 'nav_chat'.tr(),
                  ),
                ],
              ),
            ),
          ),
        ),
    );
  }

  void _checkIn(DriverTask t) => _open(
    GoCheckInPage(
      task: t,
      uploads: widget.services.uploads,
      trips: widget.services.trips,
      trucks: widget.services.trucks,
      installId: widget.services.installId,
    ),
  );

  void _load(DriverTask t) => _open(
    GoLoadingPage(
      task: t,
      uploads: widget.services.uploads,
      trips: widget.services.trips,
    ),
  );

  void _resume(MobileTrip trip) => _open(
    GoDeliveryPage(
      trip: trip,
      uploads: widget.services.uploads,
      trips: widget.services.trips,
    ),
  );
}

class _TaskList extends StatelessWidget {
  const _TaskList({
    required this.driverName,
    required this.versionLabel,
    required this.onCheckIn,
    required this.onLoad,
    required this.onDeliver,
    required this.onResume,
  });
  final String driverName;
  final String versionLabel;
  final void Function(DriverTask) onCheckIn;
  final void Function(DriverTask) onLoad;
  final void Function(String tripNo) onDeliver;
  final void Function(MobileTrip) onResume;

  @override
  Widget build(BuildContext context) {
    return BlocBuilder<TaskListBloc, TaskListState>(
      builder: (context, state) {
        final bloc = context.read<TaskListBloc>();
        final updated = state.updatedAt;
        return RefreshIndicator(
          onRefresh: () async => bloc.add(TaskListRefreshed()),
          child: ListView(
            padding: const EdgeInsets.fromLTRB(16, 16, 16, 24),
            children: [
              _Greeting(
                driverName: driverName,
                remaining: state.tasks
                    .where(
                      (t) =>
                          t.status != TaskStatus.completed &&
                          t.status != TaskStatus.cancelled,
                    )
                    .length,
              ),
              const SizedBox(height: 28),
              const _QuickActions(),
              const SizedBox(height: 28),
              Text(
                'my_tasks'.tr(),
                style: Theme.of(
                  context,
                ).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w700),
              ),
              const SizedBox(height: 4),
              if (updated != null)
                Text(
                  'tasks_last_updated'.tr(
                    namedArgs: {'time': DateFormat.Hm().format(updated)},
                  ),
                  style: Theme.of(context).textTheme.bodySmall,
                ),
              const SizedBox(height: 8),
              if (state.error != null)
                Card(
                  color: Theme.of(context).colorScheme.errorContainer,
                  child: ListTile(
                    title: Text(apiErrorText(state.error!)),
                    trailing: TextButton(
                      onPressed: () => bloc.add(TaskListRefreshed()),
                      child: Text('retry'.tr()),
                    ),
                  ),
                ),
              if (state.pendingTrip != null)
                Card(
                  child: ListTile(
                    leading: const Icon(Icons.local_shipping),
                    title: Text(state.pendingTrip!.tripNo),
                    subtitle: Text('go_pending_trip'.tr()),
                    trailing: FilledButton(
                      onPressed: () => onResume(state.pendingTrip!),
                      child: Text('go_submit_delivery'.tr()),
                    ),
                  ),
                ),
              if (state.tasks.isEmpty && !state.loading && state.error == null)
                Padding(
                  padding: const EdgeInsets.all(32),
                  child: Center(child: Text('tasks_empty'.tr())),
                ),
              if (state.loading && state.tasks.isEmpty)
                const Padding(
                  padding: EdgeInsets.all(32),
                  child: Center(child: CircularProgressIndicator()),
                ),
              for (final t in state.tasks.reversed)
                _TaskCard(
                  task: t,
                  blockingTask: blockingTaskForCheckIn(t, state.tasks),
                  onCheckIn: () => onCheckIn(t),
                  onBlockedCheckIn: (blocker) =>
                      showBlockedCheckInWarningModal(context, blocker),
                  onLoad: () => onLoad(t),
                  onDeliver: t.trip == null
                      ? null
                      : () => onDeliver(t.trip!.tripNo),
                ),
            ],
          ),
        );
      },
    );
  }
}

/// Warning modal shown on Home when a driver tries to check in to a newer task
/// while an earlier task in the queue is still unfinished.
Future<void> showBlockedCheckInWarningModal(
  BuildContext context,
  DriverTask blocker,
) {
  final cs = Theme.of(context).colorScheme;
  final tt = Theme.of(context).textTheme;
  final pickupAt = blocker.actualPickupAt ?? blocker.planAt;
  final pickupText = pickupAt == null
      ? '-'
      : DateFormat('dd/MM/yyyy HH:mm').format(pickupAt);

  Widget detailRow(IconData icon, String label, String value) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Icon(icon, size: 18, color: cs.primary),
        const SizedBox(width: 8),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                label,
                style: tt.labelSmall?.copyWith(color: cs.onSurfaceVariant),
              ),
              Text(
                value.isEmpty ? '-' : value,
                style: tt.bodyMedium?.copyWith(
                  color: cs.onSurface,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }

  return showDialog<void>(
    context: context,
    builder: (ctx) => AlertDialog(
      backgroundColor: cs.surfaceContainerHigh,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: cs.tertiary.withValues(alpha: 0.5)),
      ),
      title: Row(
        children: [
          Icon(Icons.warning_amber_rounded, color: cs.tertiary, size: 26),
          const SizedBox(width: 10),
          Expanded(
            child: Text(
              'task_blocked_modal_title'.tr(),
              style: tt.titleMedium?.copyWith(
                color: cs.onSurface,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
        ],
      ),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            'task_blocked_modal_body'.tr(),
            style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant),
          ),
          const SizedBox(height: 12),
          ClipRRect(
            borderRadius: BorderRadius.circular(10),
            child: Container(
              color: cs.surfaceContainer,
              child: IntrinsicHeight(
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Container(width: 4, color: cs.tertiary),
                    Expanded(
                      child: Padding(
                        padding: const EdgeInsets.all(12),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            if (blocker.taskNo.isNotEmpty) ...[
                              Row(
                                mainAxisAlignment:
                                    MainAxisAlignment.spaceBetween,
                                children: [
                                  Flexible(
                                    child: Text(
                                      blocker.taskNo,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: tt.labelMedium?.copyWith(
                                        fontFamily: 'monospace',
                                        color: cs.onSurfaceVariant,
                                        fontWeight: FontWeight.w600,
                                      ),
                                    ),
                                  ),
                                  const SizedBox(width: 8),
                                  Container(
                                    padding: const EdgeInsets.symmetric(
                                      horizontal: 8,
                                      vertical: 2,
                                    ),
                                    decoration: BoxDecoration(
                                      color: cs.tertiary.withValues(alpha: 0.18),
                                      borderRadius: BorderRadius.circular(999),
                                    ),
                                    child: Text(
                                      'go_status_${blocker.status.name}'.tr(),
                                      style: tt.labelSmall?.copyWith(
                                        color: cs.tertiary,
                                        fontWeight: FontWeight.w600,
                                      ),
                                    ),
                                  ),
                                ],
                              ),
                              const SizedBox(height: 10),
                            ],
                            detailRow(
                              Icons.location_on_outlined,
                              'checkin_origin'.tr(),
                              blocker.source,
                            ),
                            const SizedBox(height: 8),
                            detailRow(
                              Icons.flag_outlined,
                              'checkin_destination'.tr(),
                              blocker.destination,
                            ),
                            const SizedBox(height: 8),
                            detailRow(
                              Icons.schedule_outlined,
                              'task_actual_pickup_time'.tr(),
                              pickupText,
                            ),
                          ],
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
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

class _TaskCard extends StatelessWidget {
  const _TaskCard({
    required this.task,
    required this.blockingTask,
    required this.onCheckIn,
    required this.onBlockedCheckIn,
    required this.onLoad,
    required this.onDeliver,
  });

  final DriverTask task;
  final DriverTask? blockingTask;
  final VoidCallback onCheckIn;
  final void Function(DriverTask blocker) onBlockedCheckIn;
  final VoidCallback onLoad;
  final VoidCallback? onDeliver;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final blocked = blockingTask != null;
    Widget action;
    String? hint;
    if (task.isMultiDelivery &&
        task.status != TaskStatus.pending &&
        task.status != TaskStatus.assigned) {
      action = const SizedBox.shrink();
      hint = 'gotest_multi_drop_unavailable'.tr();
    } else {
      switch (task.status) {
        case TaskStatus.pending:
        case TaskStatus.assigned:
          action = FilledButton(
            style: blocked
                ? FilledButton.styleFrom(
                    backgroundColor: cs.surfaceContainerHighest,
                    foregroundColor: cs.onSurfaceVariant,
                  )
                : null,
            onPressed: blocked
                ? () => onBlockedCheckIn(blockingTask!)
                : onCheckIn,
            child: Text('check_in_confirm_job'.tr()),
          );
          if (blocked) hint = 'task_blocked_by_queue'.tr();
        case TaskStatus.checkedIn:
          action = task.isMultiDelivery
              ? const SizedBox.shrink()
              : FilledButton(
                  onPressed: onLoad,
                  child: Text('go_submit_loading'.tr()),
                );
          if (task.isMultiDelivery) hint = 'gotest_multi_drop_unavailable'.tr();
        case TaskStatus.inTransit:
          action = FilledButton(
            onPressed: onDeliver,
            child: Text('go_submit_delivery'.tr()),
          );
        case TaskStatus.completed:
        case TaskStatus.cancelled:
        case TaskStatus.unknown:
          action = const SizedBox.shrink();
      }
    }
    final displayAt = task.actualPickupAt ?? task.planAt;
    final plan = displayAt == null
        ? ''
        : DateFormat('dd/MM HH:mm').format(displayAt);
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final mintAccent = isDark ? cs.secondary : const Color(0xFF00A876);
    final mintText = isDark ? cs.secondary : const Color(0xFF007A55);
    final active =
        task.status == TaskStatus.inTransit ||
        task.status == TaskStatus.checkedIn;
    final accent = active ? mintAccent : cs.tertiary;
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Container(
        decoration: BoxDecoration(
          color: cs.surfaceContainer,
          borderRadius: BorderRadius.circular(8),
          border: Border(left: BorderSide(color: accent, width: 4)),
        ),
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Expanded(
                  child: Align(
                    alignment: Alignment.centerLeft,
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 8,
                        vertical: 4,
                      ),
                      decoration: BoxDecoration(
                        color: cs.primaryContainer.withValues(alpha: 0.12),
                        borderRadius: BorderRadius.circular(4),
                      ),
                      child: Text(
                        task.taskNo,
                        style: TextStyle(
                          fontFamily: 'monospace',
                          fontSize: 12,
                          fontWeight: FontWeight.w500,
                          color: cs.onSurfaceVariant,
                        ),
                      ),
                    ),
                  ),
                ),
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 10,
                    vertical: 4,
                  ),
                  decoration: BoxDecoration(
                    color: active
                        ? mintAccent.withValues(alpha: isDark ? 0.16 : 0.14)
                        : cs.surfaceContainerHighest,
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Text(
                    'go_status_${task.status.name}'.tr(),
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w500,
                      color: active ? mintText : cs.onSurfaceVariant,
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 8),
            Text(
              '${task.source} → ${task.destination}',
              style: Theme.of(
                context,
              ).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w600),
            ),
            const SizedBox(height: 8),
            Wrap(
              spacing: 16,
              runSpacing: 4,
              children: [
                if (plan.isNotEmpty) _Meta(icon: Icons.schedule, text: plan),
                if (task.licensePlate != null)
                  _Meta(
                    icon: Icons.local_shipping_outlined,
                    text: '${task.licensePlate} · ${task.truckType ?? ''}',
                  ),
              ],
            ),
            if (hint != null)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(
                  hint,
                  style: TextStyle(color: cs.error, fontSize: 13),
                ),
              ),
            if (action is! SizedBox) ...[
              const SizedBox(height: 16),
              SizedBox(width: double.infinity, height: 48, child: action),
            ],
          ],
        ),
      ),
    );
  }
}

class _Meta extends StatelessWidget {
  const _Meta({required this.icon, required this.text});
  final IconData icon;
  final String text;

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).colorScheme.onSurfaceVariant;
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Icon(icon, size: 18, color: c),
        const SizedBox(width: 4),
        Text(
          text,
          style: TextStyle(
            fontSize: 12,
            fontFamily: 'monospace',
            fontWeight: FontWeight.w500,
            color: c,
          ),
        ),
      ],
    );
  }
}

class _HomeAppBar extends StatelessWidget implements PreferredSizeWidget {
  const _HomeAppBar({required this.driverName});
  final String driverName;

  @override
  Size get preferredSize => const Size.fromHeight(64);

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final initial = driverName.trim().isEmpty
        ? '?'
        : driverName.trim().characters.first.toUpperCase();
    return AppBar(
      toolbarHeight: 64,
      automaticallyImplyLeading: false,
      titleSpacing: 16,
      backgroundColor: Colors.transparent,
      title: Row(
        children: [
          Builder(
            builder: (ctx) => GestureDetector(
              onTap: () => Scaffold.of(ctx).openDrawer(),
              child: CircleAvatar(
                radius: 20,
                backgroundColor: cs.surfaceContainerHighest,
                child: Text(
                  initial,
                  style: TextStyle(
                    color: cs.primary,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ),
          ),
          const SizedBox(width: 12),
          Text(
            'LogiTrack',
            style: TextStyle(
              color: cs.primary,
              fontWeight: FontWeight.w700,
              fontSize: 20,
            ),
          ),
        ],
      ),
      actions: [
        ValueListenableBuilder<ThemeMode>(
          valueListenable: ThemeController().themeMode,
          builder: (_, mode, _) => IconButton(
            iconSize: 24,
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
    );
  }
}

class _Greeting extends StatelessWidget {
  const _Greeting({required this.driverName, required this.remaining});
  final String driverName;
  final int remaining;

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context).textTheme;
    final cs = Theme.of(context).colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          'welcome_user'.tr(args: [driverName]),
          style: t.headlineSmall?.copyWith(fontWeight: FontWeight.w700),
        ),
        const SizedBox(height: 4),
        Text(
          'home_tasks_remaining'.tr(args: ['$remaining']),
          style: t.bodyMedium?.copyWith(color: cs.onSurfaceVariant),
        ),
      ],
    );
  }
}

class _QuickActions extends StatelessWidget {
  const _QuickActions();

  void _unavailable(BuildContext context, String key) =>
      Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => GoUnavailablePage(titleKey: key),
        ),
      );

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          'quick_actions'.tr(),
          style: Theme.of(
            context,
          ).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w700),
        ),
        const SizedBox(height: 16),
        Row(
          children: [
            Expanded(
              child: _ActionTile(
                icon: Icons.hub_outlined,
                label: 'go_menu_hubs'.tr(),
                onTap: () => _unavailable(context, 'go_menu_hubs'),
              ),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: _ActionTile(
                icon: Icons.history,
                label: 'go_menu_trip_history'.tr(),
                onTap: () => _unavailable(context, 'go_menu_trip_history'),
              ),
            ),
          ],
        ),
      ],
    );
  }
}

class _ActionTile extends StatelessWidget {
  const _ActionTile({
    required this.icon,
    required this.label,
    required this.onTap,
  });
  final IconData icon;
  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final iconW = Icon(icon, size: 24, color: cs.primary);
    final text = Text(
      label,
      style: Theme.of(
        context,
      ).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w600),
    );
    return Material(
      color: cs.surfaceContainer,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(8),
        side: BorderSide(color: cs.outlineVariant),
      ),
      child: InkWell(
        borderRadius: BorderRadius.circular(8),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [iconW, const SizedBox(height: 16), text],
          ),
        ),
      ),
    );
  }
}

class _Drawer extends StatelessWidget {
  const _Drawer({required this.versionLabel, this.onProfile});
  final String versionLabel;
  final VoidCallback? onProfile;

  static const _unavailable = [
    ('go_menu_trip_history', Icons.history),
    ('go_menu_broadcast', Icons.campaign_outlined),
    ('go_menu_holiday', Icons.calendar_month_outlined),
    ('go_menu_leave', Icons.event_busy_outlined),
    ('go_menu_hubs', Icons.place_outlined),
    ('go_menu_vehicle_expense', Icons.receipt_long_outlined),
  ];

  @override
  Widget build(BuildContext context) {
    return Drawer(
      child: SafeArea(
        child: ListView(
          children: [
            ListTile(
              title: const Text('LogiTrack - Pro'),
              subtitle: Text(versionLabel),
            ),
            const Divider(),
            if (onProfile != null)
              ListTile(
                leading: const Icon(Icons.person_outline),
                title: Text('go_menu_profile'.tr()),
                onTap: () {
                  Navigator.of(context).pop();
                  onProfile!();
                },
              ),
            for (final (key, icon) in _unavailable)
              ListTile(
                leading: Icon(icon),
                title: Text(key.tr()),
                trailing: const Icon(Icons.lock_outline, size: 18),
                onTap: () => Navigator.of(context).push(
                  MaterialPageRoute<void>(
                    builder: (_) => GoUnavailablePage(titleKey: key),
                  ),
                ),
              ),
            const Divider(),
            ListTile(
              leading: const Icon(Icons.logout),
              title: Text('logout'.tr()),
              onTap: () =>
                  context.read<SessionBloc>().add(SessionLogoutRequested()),
            ),
          ],
        ),
      ),
    );
  }
}
