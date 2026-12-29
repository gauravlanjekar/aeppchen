# Shared data of apps: its own table and Lambda, reached only through CloudFront (edge.tf).

resource "aws_dynamodb_table" "data" {
  name                        = "${var.name}-data"
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "pk"
  range_key                   = "sk"
  deletion_protection_enabled = !var.allow_destroy

  attribute {
    name = "pk"
    type = "S"
  }
  attribute {
    name = "sk"
    type = "S"
  }
  ttl {
    attribute_name = "expires"
    enabled        = true
  }
  # Shorter than the main table's 35 days: apps are erased 23 days after deletion, and their records must then leave the backups soon.
  point_in_time_recovery {
    enabled                 = true
    recovery_period_in_days = 7
  }
}

# ---- Lambda ----

data "archive_file" "data" {
  type        = "zip"
  source_file = "${path.module}/../../packages/control-plane/dist/data/index.cjs"
  output_path = "${path.module}/data.zip"
}

resource "aws_iam_role" "data" {
  name = "${var.name}-data"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "lambda.amazonaws.com" } }]
  })
}

resource "aws_iam_role_policy" "data" {
  role = aws_iam_role.data.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      # Only the records of apps, not those of people and their sign-ins. ForAllValues alone would also allow a request without keys.
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem"]
        Resource = aws_dynamodb_table.main.arn
        Condition = {
          "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["APP#*"] }
          Null                      = { "dynamodb:LeadingKeys" = "false" }
        }
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:Query", "dynamodb:UpdateItem"]
        Resource = aws_dynamodb_table.data.arn
      },
      { Effect = "Allow", Action = ["ssm:GetParameter"], Resource = "${local.secrets_arn}/viewer-secret" },
      # Only for that one secret, not for the login provider's tokens, which the same key encrypts.
      {
        Effect    = "Allow"
        Action    = ["kms:Decrypt"]
        Resource  = aws_kms_key.main.arn
        Condition = { StringEquals = { "kms:EncryptionContext:PARAMETER_ARN" = "${local.secrets_arn}/viewer-secret" } }
      },
      { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.data.arn}:*" },
    ]
  })
}

resource "aws_cloudwatch_log_group" "data" {
  name              = "/aws/lambda/${var.name}-data"
  retention_in_days = 90
}

resource "aws_lambda_function" "data" {
  function_name    = "${var.name}-data"
  role             = aws_iam_role.data.arn
  runtime          = "nodejs22.x"
  handler          = "index.handler"
  filename         = data.archive_file.data.output_path
  source_code_hash = data.archive_file.data.output_base64sha256
  memory_size      = 512
  timeout          = 15

  reserved_concurrent_executions = var.data_max_concurrency

  environment {
    variables = {
      TABLE          = aws_dynamodb_table.main.name
      DATA_TABLE     = aws_dynamodb_table.data.name
      APPS_DOMAIN    = var.apps_domain
      LIMITS         = jsonencode(var.limits)
      SECRETS_PREFIX = local.secrets_prefix
      KMS_KEY        = aws_kms_key.main.arn
    }
  }
  depends_on = [aws_cloudwatch_log_group.data, aws_iam_role_policy.data]
}

# ---- Address, only for CloudFront ----

# Never set this to NONE, also not to try something: it would open the address to everyone. The code checks the session as well.
resource "aws_lambda_function_url" "data" {
  function_name      = aws_lambda_function.data.function_name
  authorization_type = "AWS_IAM"
}

# CloudFront needs both permissions.
resource "aws_lambda_permission" "data_url" {
  statement_id           = "CloudFrontUrl"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.data.function_name
  principal              = "cloudfront.amazonaws.com"
  source_arn             = aws_cloudfront_distribution.apps.arn
  function_url_auth_type = "AWS_IAM"
}

resource "aws_lambda_permission" "data_invoke" {
  statement_id             = "CloudFrontInvokeViaUrl"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.data.function_name
  principal                = "cloudfront.amazonaws.com"
  source_arn               = aws_cloudfront_distribution.apps.arn
  invoked_via_function_url = true
}

resource "aws_cloudfront_origin_access_control" "data" {
  name                              = "${var.name}-data"
  origin_access_control_origin_type = "lambda"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# CloudFront can keep errors for a moment in spite of "no-store". With the cookie in the cache key, nobody gets another person's error.
# With Sec-Fetch-Site, a refusal that another app caused is not shown to the app itself. AWS's own CachingDisabled policy has neither.
resource "aws_cloudfront_cache_policy" "data" {
  name        = "${var.name}-data"
  min_ttl     = 0
  default_ttl = 0
  max_ttl     = 1 # with 0, CloudFront allows nothing in the cache key

  parameters_in_cache_key_and_forwarded_to_origin {
    cookies_config {
      cookie_behavior = "whitelist"
      cookies { items = ["__Host-aeppchen"] }
    }
    headers_config {
      header_behavior = "whitelist"
      headers { items = ["Sec-Fetch-Site"] }
    }
    query_strings_config { query_string_behavior = "all" }
  }
}

# Everything but Host, which must be the function URL's own.
data "aws_cloudfront_origin_request_policy" "all_but_host" { name = "Managed-AllViewerExceptHostHeader" }
