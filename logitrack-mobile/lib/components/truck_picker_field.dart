import 'dart:math' as math;

import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';

import '../features/home/data/repositories/trucks_repository.dart';

/// Lets the driver confirm — or correct — the truck they are taking for this job.
///
/// The vehicle belongs to the task, not to the driver: an admin picks it at assign time and the
/// driver is responsible for that truck for that job only. Whatever is confirmed here is what
/// lands on the trip record and on the driver's fuel/expense entries.
///
/// Tapping the field opens an anchored dropdown right at this component's position WITHOUT
/// opening the keyboard. The keyboard only appears if the user explicitly taps the search
/// input inside the dropdown.
class TruckPickerField extends StatefulWidget {
  const TruckPickerField({
    super.key,
    required this.trucks,
    required this.selected,
    required this.onChanged,
    this.loading = false,
    this.enabled = true,
  });

  final List<SelectableTruck> trucks;
  final SelectableTruck? selected;
  final ValueChanged<SelectableTruck> onChanged;
  final bool loading;
  final bool enabled;

  @override
  State<TruckPickerField> createState() => _TruckPickerFieldState();
}

class _TruckPickerFieldState extends State<TruckPickerField> {
  final _layerLink = LayerLink();
  final _overlayController = OverlayPortalController();
  final _fieldKey = GlobalKey();
  final _searchController = TextEditingController();
  final _searchFocusNode = FocusNode();
  final _tapRegionGroupId = Object();

  String _query = '';
  bool _isOpen = false;

  String _labelFor(SelectableTruck? truck) {
    if (truck == null) return '';
    return '${truck.licensePlate}  ·  ${truck.taskTruckType ?? truck.docType}';
  }

  bool get _interactive =>
      widget.enabled && !widget.loading && widget.trucks.isNotEmpty;

  @override
  void didUpdateWidget(covariant TruckPickerField oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!_interactive && _isOpen) {
      _closeDropdown();
    }
  }

  @override
  void dispose() {
    _searchFocusNode.dispose();
    _searchController.dispose();
    super.dispose();
  }

  void _toggleDropdown() {
    if (!_interactive) return;
    if (_isOpen) {
      _closeDropdown();
    } else {
      _openDropdown();
    }
  }

  void _openDropdown() {
    if (!_interactive) return;
    // Ensure any previous keyboard focus is dismissed so tapping the dropdown
    // never pops up the keyboard automatically.
    FocusScope.of(context).unfocus();
    setState(() {
      _isOpen = true;
      _query = '';
      _searchController.clear();
    });
    _overlayController.show();
  }

  void _closeDropdown() {
    _searchFocusNode.unfocus();
    if (_overlayController.isShowing) {
      _overlayController.hide();
    }
    if (mounted) {
      setState(() {
        _isOpen = false;
        _query = '';
        _searchController.clear();
      });
    }
  }

  void _selectTruck(SelectableTruck truck) {
    _closeDropdown();
    widget.onChanged(truck);
  }

  List<SelectableTruck> _filteredTrucks() {
    final term = _query.trim().toLowerCase();
    if (term.isEmpty) return widget.trucks;
    return widget.trucks.where((truck) {
      final haystack =
          '${truck.licensePlate} ${truck.docType} ${truck.taskTruckType ?? ''} ${truck.model ?? ''}'
              .toLowerCase();
      return haystack.contains(term);
    }).toList();
  }

  Widget _buildOverlay(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    final media = MediaQuery.of(context);

    final box = _fieldKey.currentContext?.findRenderObject() as RenderBox?;
    final fieldSize = box?.size ?? const Size(280, 48);
    final fieldTopLeft = box?.localToGlobal(Offset.zero) ?? Offset.zero;
    final fieldBottom = fieldTopLeft.dy + fieldSize.height;

    final usableBottom =
        media.size.height - media.viewInsets.bottom - media.padding.bottom;
    final spaceBelow = usableBottom - fieldBottom - 8;
    final spaceAbove = fieldTopLeft.dy - media.padding.top - 8;

    // Open below when there is room; flip directly above when the keyboard or bottom edge
    // crowds the space below so the dropdown stays anchored and never covered by keyboard.
    final openAbove = spaceBelow < 180 && spaceAbove > spaceBelow;
    final availableSpace = openAbove ? spaceAbove : spaceBelow;
    final maxHeight = math.max(120.0, math.min(260.0, availableSpace));

    final visible = _filteredTrucks();

    return CompositedTransformFollower(
      link: _layerLink,
      showWhenUnlinked: false,
      targetAnchor: openAbove ? Alignment.topLeft : Alignment.bottomLeft,
      followerAnchor: openAbove ? Alignment.bottomLeft : Alignment.topLeft,
      offset: Offset(0, openAbove ? -4 : 4),
      child: Align(
        alignment: openAbove ? Alignment.bottomLeft : Alignment.topLeft,
        child: TapRegion(
          groupId: _tapRegionGroupId,
          child: Material(
            elevation: 8,
            color: cs.surfaceContainerHigh,
            borderRadius: BorderRadius.circular(10),
            clipBehavior: Clip.antiAlias,
            child: Container(
              width: fieldSize.width,
              constraints: BoxConstraints(maxHeight: maxHeight),
              decoration: BoxDecoration(
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: cs.outlineVariant),
              ),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  // Search bar inside the dropdown — autofocus is FALSE so keyboard
                  // only appears when the user explicitly taps here to type.
                  Padding(
                    padding: const EdgeInsets.fromLTRB(8, 8, 8, 6),
                    child: TextField(
                      controller: _searchController,
                      focusNode: _searchFocusNode,
                      autofocus: false,
                      style: tt.bodySmall,
                      decoration: InputDecoration(
                        isDense: true,
                        contentPadding: const EdgeInsets.symmetric(
                          horizontal: 10,
                          vertical: 8,
                        ),
                        prefixIcon: const Icon(Icons.search, size: 18),
                        prefixIconConstraints: const BoxConstraints(
                          minWidth: 34,
                          minHeight: 32,
                        ),
                        suffixIcon: _query.isNotEmpty
                            ? IconButton(
                                icon: const Icon(Icons.close, size: 16),
                                padding: EdgeInsets.zero,
                                constraints: const BoxConstraints(
                                  minWidth: 32,
                                  minHeight: 32,
                                ),
                                onPressed: () {
                                  _searchController.clear();
                                  setState(() => _query = '');
                                },
                              )
                            : null,
                        hintText: 'truck_search_hint'.tr(),
                        border: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(8),
                        ),
                      ),
                      onChanged: (value) => setState(() => _query = value),
                    ),
                  ),
                  Divider(
                    height: 1,
                    color: cs.outlineVariant.withValues(alpha: 0.35),
                  ),
                  Flexible(
                    child: visible.isEmpty
                        ? Padding(
                            padding: const EdgeInsets.all(16),
                            child: Text(
                              'truck_none_found'.tr(),
                              textAlign: TextAlign.center,
                              style: tt.bodyMedium?.copyWith(
                                color: cs.onSurfaceVariant,
                              ),
                            ),
                          )
                        : ListView.separated(
                            padding: const EdgeInsets.symmetric(vertical: 4),
                            shrinkWrap: true,
                            itemCount: visible.length,
                            separatorBuilder: (_, _) => Divider(
                              height: 1,
                              color: cs.outlineVariant.withValues(alpha: 0.25),
                            ),
                            itemBuilder: (_, index) {
                              final truck = visible[index];
                              final isSelected = truck.id == widget.selected?.id;
                              final subtitle = [
                                truck.taskTruckType ?? truck.docType,
                                truck.model,
                              ]
                                  .where((v) => v != null && v.isNotEmpty)
                                  .join(' · ');

                              return ListTile(
                                dense: true,
                                visualDensity: VisualDensity.compact,
                                leading: Icon(
                                  isSelected
                                      ? Icons.check_circle
                                      : Icons.local_shipping_outlined,
                                  size: 20,
                                  color: isSelected
                                      ? cs.primary
                                      : cs.onSurfaceVariant,
                                ),
                                title: Text(
                                  truck.licensePlate,
                                  style: tt.bodyMedium?.copyWith(
                                    fontWeight: FontWeight.w600,
                                    color:
                                        isSelected ? cs.primary : cs.onSurface,
                                  ),
                                ),
                                subtitle: subtitle.isEmpty
                                    ? null
                                    : Text(
                                        subtitle,
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                        style: tt.labelSmall?.copyWith(
                                          color: cs.onSurfaceVariant,
                                        ),
                                      ),
                                onTap: () => _selectTruck(truck),
                              );
                            },
                          ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final missing = widget.selected == null;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          'truck_confirm_label'.tr(),
          style: theme.textTheme.labelLarge,
        ),
        const SizedBox(height: 6),
        OverlayPortal(
          controller: _overlayController,
          overlayChildBuilder: _buildOverlay,
          child: TapRegion(
            groupId: _tapRegionGroupId,
            onTapOutside: (_) {
              if (_isOpen) _closeDropdown();
            },
            child: CompositedTransformTarget(
              link: _layerLink,
              child: InkWell(
                key: _fieldKey,
                onTap: _interactive ? _toggleDropdown : null,
                borderRadius: BorderRadius.circular(8),
                child: InputDecorator(
                  isFocused: _isOpen,
                  decoration: InputDecoration(
                    isDense: true,
                    border: const OutlineInputBorder(),
                    enabled: widget.enabled,
                    errorText: missing && !widget.loading && !_isOpen
                        ? 'truck_required'.tr()
                        : null,
                    prefixIcon: const Icon(Icons.local_shipping_outlined),
                    suffixIcon: widget.loading
                        ? const Padding(
                            padding: EdgeInsets.all(12),
                            child: SizedBox(
                              width: 16,
                              height: 16,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            ),
                          )
                        : Icon(
                            _isOpen
                                ? Icons.arrow_drop_up
                                : Icons.arrow_drop_down,
                          ),
                  ),
                  child: Text(
                    widget.selected == null
                        ? (widget.trucks.isEmpty && !widget.loading
                              ? 'truck_none_available'.tr()
                              : 'truck_select'.tr())
                        : _labelFor(widget.selected),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: widget.selected == null
                        ? theme.textTheme.bodyMedium?.copyWith(
                            color: theme.hintColor,
                          )
                        : theme.textTheme.bodyMedium?.copyWith(
                            fontWeight: FontWeight.w600,
                          ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }
}
