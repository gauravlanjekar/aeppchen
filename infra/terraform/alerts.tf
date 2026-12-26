# Emails to alert_email. AWS sends a message first, in which the address must be confirmed.

locals {
  alerts = var.alert_email == null ? 0 : 1
  log_alerts = var.alert_email == null ? {} : {
    login = {
      threshold   = 2
      description = "People may be unable to sign in to ${var.name}. Has the login provider's client secret expired? See docs/operations.md, Alerts."
    }
    secret-expiry = {
      threshold   = 1
      description = "The login provider's client secret for ${var.name} expires soon or has expired. See docs/operations.md, Alerts."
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

# ---- Problems that the control plane reports in its log. The words come from packages/control-plane/src/alerts.ts ----

resource "aws_cloudwatch_log_metric_filter" "alerts" {
  for_each       = local.log_alerts
  name           = "${var.name}-${each.key}"
  log_group_name = aws_cloudwatch_log_group.control_plane.name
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

# ---- The job that runs every 5 minutes ----

# AWS tries a failed run three times, so this is at least two failed runs in 15 minutes.
resource "aws_cloudwatch_metric_alarm" "failing" {
  count               = local.alerts
  alarm_name          = "${var.name}-job-failing"
  alarm_description   = "The regular clean-up and repair of ${var.name} keeps failing. Access changes may not reach visitors, and deleted files may not be erased. See docs/operations.md, Alerts."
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

  dynamic "notification" {
    for_each = toset(["ACTUAL", "FORECASTED"])
    content {
      notification_type          = notification.value
      comparison_operator        = "GREATER_THAN"
      threshold                  = 100
      threshold_type             = "PERCENTAGE"
      subscriber_email_addresses = [var.alert_email]
    }
  }
}
