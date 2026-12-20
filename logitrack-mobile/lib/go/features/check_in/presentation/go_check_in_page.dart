import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:flutter_bloc/flutter_bloc.dart';
import 'package:geolocator/geolocator.dart';

import '../../../../components/check_in_widgets.dart';
import '../../../../components/truck_picker_field.dart';
import '../../../../core/api/upload_client.dart';
import '../../../../features/home/data/repositories/trucks_repository.dart' show SelectableTruck;
import '../../../core/error_text.dart';
import '../../../shared/evidence_form_bloc.dart';
import '../../../shared/photo_capture.dart';
import '../../tasks/domain/driver_task.dart';
import '../../trips/data/go_trip_repository.dart';
import '../data/go_truck_repository.dart';
import 'check_in_bloc.dart';

/// The gotest check-in (spec mobile-go-core-loop R12), styled to match the Stitch
/// Check-In (Multi-Photo) design: trip summary card, 2-slot photo grid (Source Entrance
/// + Customer App Task), GPS metadata strip, truck picker, arrival confirmation, and CTA.
/// Pops `true` when checked in.
class GoCheckInPage extends StatelessWidget {
  const GoCheckInPage({
    super.key,
    required this.task,
    required this.uploads,
    required this.trips,
    required this.trucks,
    required this.installId,
  });

  final DriverTask task;
  final UploadClient uploads;
  final GoTripRepository trips;
  final GoTruckRepository trucks;
  final String installId;

  @override
  Widget build(BuildContext context) {
    return BlocProvider<EvidenceFormBloc>(
      create: (_) => CheckInBloc(uploads: uploads, trips: trips, task: task, installId: installId),
      child: BlocListener<EvidenceFormBloc, EvidenceState>(
        listenWhen: (a, b) => a.result == null && b.result != null,
        listener: (context, _) => Navigator.of(context).pop(true),
        child: _GoCheckInView(task: task, trucks: trucks),
      ),
    );
  }
}

class _GoCheckInView extends StatefulWidget {
  const _GoCheckInView({required this.task, required this.trucks});

  final DriverTask task;
  final GoTruckRepository trucks;

  @override
  State<_GoCheckInView> createState() => _GoCheckInViewState();
}

class _GoCheckInViewState extends State<_GoCheckInView> {
  final _capture = PhotoCapture();
  bool _arrivalConfirmed = false;
  Position? _position;
  bool _gpsLoading = false;
  List<Map<String, String>> _helpers = const [];
  Object? _helpersError;
  String? _selectedHelperId;
  String? _selectedHelperName;

  static const _errorOverrides = {
    'queue_blocked': 'task_blocked_by_queue',
    'not_task_owner': 'checkin_error_not_task_owner',
    'task_not_open': 'checkin_error_task_not_open',
    'unknown_vehicle_class': 'truck_error_unknown_class',
  };

  @override
  void initState() {
    super.initState();
    _fetchGps();
    _loadHelpers();
  }

  Future<void> _loadHelpers() async {
    try {
      final list = await widget.trucks.companyDrivers();
      if (!mounted) return;
      setState(() {
        _helpers = list;
        _helpersError = null;
      });
    } catch (e) {
      if (mounted) setState(() => _helpersError = e);
    }
  }

  void _setHelper(String? id, String? name) {
    setState(() {
      _selectedHelperId = id;
      _selectedHelperName = name;
    });
    final bloc = context.read<EvidenceFormBloc>();
    final nextFields = Map<String, Object?>.from(bloc.state.fields);
    if (id != null && id.isNotEmpty) {
      nextFields[CheckInBloc.fieldHelperDriverId] = id;
    } else {
      nextFields.remove(CheckInBloc.fieldHelperDriverId);
    }
    bloc.add(EvidenceFieldsChanged(nextFields));
  }

  Future<void> _showHelperPicker() async {
    if (_helpers.isEmpty) {
      await _loadHelpers();
    }
    if (!mounted) return;
    if (_helpers.isEmpty) {
      final msg = _helpersError != null
          ? apiErrorText(_helpersError!)
          : 'helper_none_selected'.tr();
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(msg)),
      );
      return;
    }
    final query = ValueNotifier<String>('');
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setSheet) => DraggableScrollableSheet(
          expand: false,
          initialChildSize: 0.65,
          builder: (ctx, scrollCtrl) => Column(
            children: [
              Padding(
                padding: const EdgeInsets.all(12),
                child: TextField(
                  autofocus: false,
                  decoration: InputDecoration(
                    prefixIcon: const Icon(Icons.search),
                    hintText: 'helper_search'.tr(),
                    border: const OutlineInputBorder(),
                  ),
                  onChanged: (v) => query.value = v.toLowerCase(),
                ),
              ),
              Expanded(
                child: ValueListenableBuilder<String>(
                  valueListenable: query,
                  builder: (ctx, q, _) {
                    final filtered = _helpers
                        .where((d) => (d['name'] ?? '').toLowerCase().contains(q))
                        .toList();
                    return ListView.builder(
                      controller: scrollCtrl,
                      itemCount: filtered.length,
                      itemBuilder: (ctx, i) {
                        final d = filtered[i];
                        final id = d['id']!;
                        final checked = _selectedHelperId == id;
                        return CheckboxListTile(
                          value: checked,
                          title: Text(d['name'] ?? id),
                          onChanged: (v) {
                            setSheet(() {});
                            if (v == true) {
                              _setHelper(id, d['name'] ?? id);
                              Navigator.pop(ctx);
                            } else {
                              _setHelper(null, null);
                            }
                          },
                        );
                      },
                    );
                  },
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Future<void> _fetchGps() async {
    if (_gpsLoading) return;
    setState(() => _gpsLoading = true);
    try {
      final enabled = await Geolocator.isLocationServiceEnabled();
      if (!enabled) {
        if (mounted) setState(() => _gpsLoading = false);
        return;
      }
      var perm = await Geolocator.checkPermission();
      if (perm == LocationPermission.denied) {
        perm = await Geolocator.requestPermission();
      }
      if (perm == LocationPermission.denied || perm == LocationPermission.deniedForever) {
        if (mounted) setState(() => _gpsLoading = false);
        return;
      }
      final pos = await Geolocator.getCurrentPosition(
        locationSettings: const LocationSettings(accuracy: LocationAccuracy.high),
      );
      if (mounted) {
        setState(() {
          _position = pos;
          _gpsLoading = false;
        });
      }
    } catch (_) {
      if (mounted) setState(() => _gpsLoading = false);
    }
  }

  Future<void> _captureSlot(String slotId, {required bool screenshot}) async {
    final bloc = context.read<EvidenceFormBloc>();
    final photo = screenshot ? await _capture.screenshot() : await _capture.camera();
    if (photo != null && mounted) {
      bloc.add(EvidencePhotoSet(slotId, photo));
    }
  }

  void _handleSubmit(EvidenceState state) {
    final missing = <String>[];
    if (state.photos['checkin_photo'] == null) {
      missing.add('checkin_entrance_photo_required'.tr());
    }
    if (state.photos['checkin_app'] == null) {
      missing.add('checkin_app_screenshot_required'.tr());
    }
    final hasTruck =
        (state.fields[CheckInBloc.fieldTruckId] as String?)?.isNotEmpty == true;
    if (!hasTruck) {
      missing.add('truck_required'.tr());
    }
    if (missing.isNotEmpty) {
      showCheckInValidationModal(context: context, messages: missing);
      return;
    }
    context.read<EvidenceFormBloc>().add(EvidenceSubmitted());
  }

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    final taskDisplayId = widget.task.taskNo.isEmpty
        ? widget.task.id.substring(0, widget.task.id.length.clamp(0, 8))
        : widget.task.taskNo;

    return Scaffold(
      backgroundColor: cs.surface,
      appBar: AppBar(
        backgroundColor: cs.surface,
        surfaceTintColor: Colors.transparent,
        leading: IconButton(
          icon: Icon(Icons.arrow_back, color: cs.primary),
          onPressed: () => Navigator.of(context).pop(),
        ),
        title: Text(
          'checkin_title'.tr(),
          style: tt.titleLarge?.copyWith(
            color: cs.primary,
            fontWeight: FontWeight.w700,
          ),
        ),
        actions: const [
          Padding(
            padding: EdgeInsets.only(right: 16),
            child: CheckInDriverAvatar(),
          ),
        ],
      ),
      body: SafeArea(
        top: false,
        child: BlocConsumer<EvidenceFormBloc, EvidenceState>(
          listenWhen: (prev, next) =>
              (next.error != null && next.error != prev.error) ||
              (next.missingKey != null && next.missingKey != prev.missingKey),
          listener: (context, state) {
            if (state.error != null) {
              showCheckInValidationModal(
                context: context,
                messages: [
                  apiErrorText(state.error!, overrides: _errorOverrides),
                ],
                isError: true,
              );
            } else if (state.missingKey != null) {
              showCheckInValidationModal(
                context: context,
                messages: [
                  'go_required_missing'.tr(
                    namedArgs: {'item': state.missingKey!.tr()},
                  ),
                ],
              );
            }
          },
          builder: (context, state) {
            final entrancePhoto = state.photos['checkin_photo'];
            final appPhoto = state.photos['checkin_app'];
            final lat = entrancePhoto?.lat ?? _position?.latitude;
            final lng = entrancePhoto?.lng ?? _position?.longitude;

            return LayoutBuilder(
              builder: (context, constraints) => SingleChildScrollView(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
                child: ConstrainedBox(
                  constraints: BoxConstraints(
                    minHeight: (constraints.maxHeight - 20).clamp(0, double.infinity),
                  ),
                  child: IntrinsicHeight(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        CheckInTripSummaryCard(
                          taskDisplayId: taskDisplayId,
                          sourceName: widget.task.source,
                          statusLabel: 'checkin_status_active'.tr(),
                          details: [
                            if (widget.task.destination.isNotEmpty)
                              CheckInSummaryDetail(
                                icon: Icons.flag_outlined,
                                label: 'checkin_destination'.tr(),
                                value: widget.task.destination,
                              ),
                          ],
                        ),
                        const SizedBox(height: 10),
                        CheckInPhotosSection(
                          entranceSlot: CheckInPhotoSlotData(
                            icon: Icons.add_a_photo_outlined,
                            title: 'checkin_slot_entrance_title'.tr(),
                            subtitle: 'checkin_slot_entrance_desc'.tr(),
                            bytes: entrancePhoto?.bytes,
                            onTap: state.busy
                                ? null
                                : () => _captureSlot('checkin_photo', screenshot: false),
                          ),
                          customerAppSlot: CheckInPhotoSlotData(
                            icon: Icons.inventory_2_outlined,
                            title: 'checkin_slot_customer_app_title'.tr(),
                            subtitle: 'checkin_slot_customer_app_desc'.tr(),
                            bytes: appPhoto?.bytes,
                            onTap: state.busy
                                ? null
                                : () => _captureSlot('checkin_app', screenshot: true),
                          ),
                          latitude: lat,
                          longitude: lng,
                          gpsLoading: _gpsLoading,
                          onRetryGps: _fetchGps,
                        ),
                        const SizedBox(height: 10),
                        Container(
                          decoration: BoxDecoration(
                            color: cs.surfaceContainer,
                            borderRadius: BorderRadius.circular(12),
                            border: Border.all(
                              color: cs.outlineVariant.withValues(alpha: 0.4),
                            ),
                          ),
                          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                          child: _TruckPicker(task: widget.task, trucks: widget.trucks),
                        ),
                        const SizedBox(height: 10),
                        CheckInHelperField(
                          selectedNames: _selectedHelperName == null
                              ? const []
                              : [_selectedHelperName!],
                          enabled: !state.busy,
                          onClear: () => _setHelper(null, null),
                          onSelectTap: _showHelperPicker,
                        ),
                        const Spacer(),
                        const SizedBox(height: 10),
                        CheckInArrivalConfirmationCard(
                          value: _arrivalConfirmed,
                          enabled: !state.busy,
                          onChanged: (v) => setState(() => _arrivalConfirmed = v),
                        ),
                        const SizedBox(height: 10),
                        if (state.busy && state.total > 0)
                          Padding(
                            padding: const EdgeInsets.only(bottom: 6),
                            child: Text(
                              'upload_progress'.tr(
                                namedArgs: {
                                  'done': '${state.done}',
                                  'total': '${state.total}',
                                },
                              ),
                              style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant),
                            ),
                          ),
                        CheckInConfirmButton(
                          enabled: _arrivalConfirmed,
                          submitting: state.busy,
                          label: state.error != null
                              ? 'retry'.tr()
                              : 'checkin_confirm_start_loading'.tr(),
                          onPressed: () => _handleSubmit(state),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            );
          },
        ),
      ),
    );
  }
}

/// The truck of this job from the driver's company fleet; preselects the job's truck.
class _TruckPicker extends StatefulWidget {
  const _TruckPicker({required this.task, required this.trucks});
  final DriverTask task;
  final GoTruckRepository trucks;

  @override
  State<_TruckPicker> createState() => _TruckPickerState();
}

class _TruckPickerState extends State<_TruckPicker> {
  List<SelectableTruck> _list = const [];
  SelectableTruck? _selected;
  bool _loading = true;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final list = await widget.trucks.companyTrucks();
      if (!mounted) return;
      final pre = list.where((t) => t.id == widget.task.truckId).firstOrNull;
      setState(() {
        _list = list;
        _loading = false;
      });
      if (pre != null) _pick(pre);
    } catch (_) {
      if (mounted) setState(() => _loading = false);
    }
  }

  void _pick(SelectableTruck t) {
    setState(() => _selected = t);
    final bloc = context.read<EvidenceFormBloc>();
    bloc.add(
      EvidenceFieldsChanged({
        ...bloc.state.fields,
        CheckInBloc.fieldTruckId: t.id,
      }),
    );
  }

  @override
  Widget build(BuildContext context) {
    return TruckPickerField(
      trucks: _list,
      selected: _selected,
      loading: _loading,
      onChanged: _pick,
    );
  }
}
