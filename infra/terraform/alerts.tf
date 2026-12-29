# Emails to alert_email. AWS sends a message first, in which the address must be confirmed.

locals {
  alerts = var.alert_email == null ? 0 : 1
  log_alerts = var.alert_email == null ? {} : {
    login = {
      log_group   = aws_cloudwatch_log_group.control_plane.name
      threshold   = 2
      description = "People may be unable to sign in to ${var.name}. Has the login provider's client secret expired? See docs/operations.md, Alerts."
    }
    secret-expiry = {
      log_group   = aws_cloudwatch_log_group.control_plane.name
      threshold   = 1
      description = "The login provider's client secret for ${var.name} expires soon or has expired. See docs/operations.md, Alerts."
    }
    data = {
      log_group   = aws_cloudwatch_log_group.data.name
      threshold   = 3
      description = "Apps in ${var.name} may be unable to read or save shared data. See docs/operations.md, Alerts."
    }
  }
  throttle_alerts = var.alert_email == null ? {} : {
    control-plane = {
      function    = aws_lambda_function.control_plane.function_name
      description = "AWS turned away requests to the control plane of ${var.name}, because too many ran at once. People may be unable to sign in. See docs/operations.md, Alerts."
    }
    data = {
      function    = aws_lambda_function.data.function_name
      description = "AWS turned away requests for shared data in ${var.name}, because too many ran at once. An app may be asking too often. See docs/operations.md, Alerts."
    }
  }
}

resource "aws_sns_topic" "alerts" {
  count = local.alerts
  name  = "${var.name}-alerts"
}

resource "aws_sns_topic_subscription" "alerts" {
  count     = local.alerts
  topic_arn = aws_sns_topic.alerts[0].arn
  protocol  = "email"
  endpoint  = var.alert_email
}

# ---- Problems that the Lambdas report in their logs. The words come from packages/control-plane/src/alerts.ts ----

resource "aws_cloudwatch_log_metric_filter" "alerts" {
  for_each       = local.log_alerts
  name           = "${var.name}-${each.key}"
  log_group_name = each.value.log_group
  pattern        = "\"ALERT ${each.key}:\""
  metric_transformation {
    namespace = var.name
    name      = each.key
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "log" {
  for_each            = local.log_alerts
  alarm_name          = "${var.name}-${each.key}"
  alarm_description   = each.value.description
  namespace           = var.name
  metric_name         = aws_cloudwatch_log_metric_filter.alerts[each.key].metric_transformation[0].name
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = each.value.threshold
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts[0].arn]
}

# ---- Problems that only AWS sees ----

# A Lambda that runs out of time or does not start writes no ALERT line.
resource "aws_cloudwatch_metric_alarm" "data_failing" {
  count               = local.alerts
  alarm_name          = "${var.name}-data-failing"
  alarm_description   = "The Lambda for shared data in ${var.name} stops with an error or runs out of time. Apps may be unable to read or save shared data. See docs/operations.md, Alerts."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.data.function_name }
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 3
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts[0].arn]
}

resource "aws_cloudwatch_metric_alarm" "throttled" {
  for_each            = local.throttle_alerts
  alarm_name          = "${var.name}-${each.key}-throttled"
  alarm_description   = each.value.description
  namespace           = "AWS/Lambda"
  metric_name         = "Throttles"
  dimensions          = { FunctionName = each.value.function }
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts[0].arn]
}

# A loop that asks too often needs little concurrency, so the throttle alarm does not see it, and the cost alert is hours late.
resource "aws_cloudwatch_metric_alarm" "data_busy" {
  count               = local.alerts
  alarm_name          = "${var.name}-data-busy"
  alarm_description   = "Apps in ${var.name} ask for shared data far more often than usual. This costs money. See docs/operations.md, Alerts."
  namespace           = "AWS/Lambda"
  metric_name         = "Invocations"
  dimensions          = { FunctionName = aws_lambda_function.data.function_name }
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = var.alert_data_requests_per_hour
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts[0].arn]
}

# ---- The job that runs every 5 minutes ----

# AWS tries a failed run three times, so this is at least two failed runs in 15 minutes.
resource "aws_cloudwatch_metric_alarm" "failing" {
  count               = local.alerts
  alarm_name          = "${var.name}-job-failing"
  alarm_description   = "The regular clean-up and repair of ${var.name} keeps failing. Access changes may not reach visitors, and deleted files and shared data may not be erased. See docs/operations.md, Alerts."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.control_plane.function_name }
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 4
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts[0].arn]
  ok_actions          = [aws_sns_topic.alerts[0].arn]
}

resource "aws_cloudwatch_metric_alarm" "stopped" {
  count               = local.alerts
  alarm_name          = "${var.name}-job-stopped"
  alarm_description   = "${var.name} has not run at all for 30 minutes, although it should every 5 minutes. See docs/operations.md, Alerts."
  namespace           = "AWS/Lambda"
  metric_name         = "Invocations"
  dimensions          = { FunctionName = aws_lambda_function.control_plane.function_name }
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 2
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  treat_missing_data  = "breaching"
  alarm_actions       = [aws_sns_topic.alerts[0].arn]
  ok_actions          = [aws_sns_topic.alerts[0].arn]
}

# ---- Cost alert ----

resource "aws_budgets_budget" "alert" {
  count        = local.alerts
  name         = "${var.name}-alert"
  budget_type  = "COST"
  limit_amount = tostring(var.alert_monthly_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  # AWS sends each of these once a month. The higher ones tell when costs keep rising after the first email.
  dynamic "notification" {
    for_each = [
      { type = "ACTUAL", percent = 100 },
      { type = "FORECASTED", percent = 100 },
      { type = "ACTUAL", percent = 300 },
      { type = "ACTUAL", percent = 1000 },
    ]
    content {
      notification_type          = notification.value.type
      comparison_operator        = "GREATER_THAN"
      threshold                  = notification.value.percent
      threshold_type             = "PERCENTAGE"
      subscriber_email_addresses = [var.alert_email]
    }
  }
}
