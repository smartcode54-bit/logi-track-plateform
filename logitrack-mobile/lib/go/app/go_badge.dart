import 'package:flutter/material.dart';

/// Shared app bar for gotest pages.
AppBar goAppBar(String title, {List<Widget> actions = const []}) => AppBar(
      title: Text(title, overflow: TextOverflow.ellipsis),
      actions: actions,
    );
