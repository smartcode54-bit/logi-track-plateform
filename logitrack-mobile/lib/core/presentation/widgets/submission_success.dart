import 'package:flutter/material.dart';

/// A successful save must be acknowledged before clearing a draft or navigating.
Future<void> showSubmissionSuccess({
  required BuildContext context,
  required String title,
  required Widget content,
}) async {
  await showDialog<void>(
    context: context,
    barrierDismissible: false,
    builder: (ctx) => PopScope<void>(
      canPop: false,
      child: AlertDialog(
        scrollable: true,
        icon: const Icon(Icons.check_circle, color: Colors.green, size: 48),
        title: Text(title),
        content: content,
        actions: [
          FilledButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: Text(MaterialLocalizations.of(ctx).okButtonLabel),
          ),
        ],
      ),
    ),
  );
}
