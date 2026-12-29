terraform {
  required_version = ">= 1.6"
  required_providers {
    aws     = { source = "hashicorp/aws", version = "~> 6.0" }
    archive = { source = "hashicorp/archive", version = "~> 2.4" }
  }
}

provider "aws" {
  region = var.region
  default_tags { tags = { project = var.name } }
}

# CloudFront only accepts certificates from us-east-1.
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"
  default_tags { tags = { project = var.name } }
}

data "aws_caller_identity" "current" {}

locals {
  bucket = "${var.name}-apps-${data.aws_caller_identity.current.account_id}"
  # Terraform knows only the names, so no secret ends up in its state. The login provider's secret is stored by hand (see
  # docs/install.md). The Lambda makes the other two itself: signing-secret and viewer-secret.
  secrets_prefix = "/${var.name}"
  secret_param   = "${local.secrets_prefix}/oidc-client-secret"
  secrets_arn    = "arn:aws:ssm:${var.region}:${data.aws_caller_identity.current.account_id}:parameter${local.secrets_prefix}"
}

# Encrypts the secrets above, and the login provider's tokens in the database.
resource "aws_kms_key" "main" {
  description             = var.name
  enable_key_rotation     = true
  deletion_window_in_days = var.allow_destroy ? 7 : 30
}

# ---- Data ----

resource "aws_s3_bucket" "apps" {
  bucket        = local.bucket
  force_destroy = var.allow_destroy
}

resource "aws_s3_bucket_public_access_block" "apps" {
  bucket                  = aws_s3_bucket.apps.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# Zip files that owners download. The link works for minutes, the file goes after a day.
resource "aws_s3_bucket_lifecycle_configuration" "apps" {
  bucket = aws_s3_bucket.apps.id
  rule {
    id     = "exports"
    status = "Enabled"
    filter { prefix = "exports/" }
    expiration { days = 1 }
    abort_incomplete_multipart_upload { days_after_initiation = 1 }
  }
}

resource "aws_dynamodb_table" "main" {
  name                        = coalesce(var.table_name, var.name)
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
  attribute {
    name = "ownerSub"
    type = "S"
  }
  global_secondary_index {
    name            = "byOwner"
    hash_key        = "ownerSub"
    range_key       = "pk"
    projection_type = "ALL"
  }
  ttl {
    attribute_name = "expires"
    enabled        = true
  }
  point_in_time_recovery { enabled = true }
}

# ---- Control plane ----

data "archive_file" "control_plane" {
  type        = "zip"
  source_file = "${path.module}/../../packages/control-plane/dist/index.cjs"
  output_path = "${path.module}/control-plane.zip"
}

resource "aws_iam_role" "control_plane" {
  name = "${var.name}-control-plane"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "lambda.amazonaws.com" } }]
  })
}

resource "aws_iam_role_policy" "control_plane" {
  role = aws_iam_role.control_plane.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], Resource = ["${aws_s3_bucket.apps.arn}/apps/*", "${aws_s3_bucket.apps.arn}/exports/*"] },
      { Effect = "Allow", Action = ["s3:GetObject"], Resource = "${aws_s3_bucket.apps.arn}/lib/*" },
      { Effect = "Allow", Action = ["s3:ListBucket"], Resource = aws_s3_bucket.apps.arn },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:Query", "dynamodb:UpdateItem"]
        Resource = [aws_dynamodb_table.main.arn, "${aws_dynamodb_table.main.arn}/index/byOwner"]
      },
      { Effect = "Allow", Action = ["dynamodb:Scan"], Resource = "${aws_dynamodb_table.main.arn}/index/byOwner" },
      # Shared data: enough to erase it, not to read it. The conditions keep the replies to the keys and counters.
      {
        Effect   = "Allow"
        Action   = ["dynamodb:UpdateItem"]
        Resource = aws_dynamodb_table.data.arn
        Condition = {
          "ForAllValues:StringEquals" = { "dynamodb:Attributes" = ["pk", "sk", "closed", "records", "bytes", "change"] }
          StringEqualsIfExists        = { "dynamodb:ReturnValues" = ["NONE", "UPDATED_NEW"] }
          Null                        = { "dynamodb:Attributes" = "false" }
        }
      },
      {
        Effect    = "Allow"
        Action    = ["dynamodb:DeleteItem"]
        Resource  = aws_dynamodb_table.data.arn
        Condition = { StringEqualsIfExists = { "dynamodb:ReturnValues" = "NONE" } }
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:Query"]
        Resource = aws_dynamodb_table.data.arn
        Condition = {
          "ForAllValues:StringEquals" = { "dynamodb:Attributes" = ["pk", "sk"] }
          StringEquals                = { "dynamodb:Select" = "SPECIFIC_ATTRIBUTES" }
          Null                        = { "dynamodb:Attributes" = "false" }
        }
      },
      {
        Effect   = "Allow"
        Action   = ["cloudfront-keyvaluestore:DescribeKeyValueStore", "cloudfront-keyvaluestore:GetKey", "cloudfront-keyvaluestore:ListKeys", "cloudfront-keyvaluestore:PutKey"]
        Resource = aws_cloudfront_key_value_store.apps.arn
      },
      {
        Effect   = "Allow"
        Action   = ["ssm:GetParameter"]
        Resource = "${local.secrets_arn}/*"
      },
      {
        Effect   = "Allow"
        Action   = ["ssm:PutParameter"]
        Resource = ["${local.secrets_arn}/signing-secret", "${local.secrets_arn}/viewer-secret"]
      },
      { Effect = "Allow", Action = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey"], Resource = aws_kms_key.main.arn },
      { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.control_plane.arn}:*" },
    ]
  })
}

resource "aws_cloudwatch_log_group" "control_plane" {
  name              = "/aws/lambda/${var.name}-control-plane"
  retention_in_days = 90
}

resource "aws_lambda_function" "control_plane" {
  function_name    = "${var.name}-control-plane"
  role             = aws_iam_role.control_plane.arn
  runtime          = "nodejs22.x"
  handler          = "index.handler"
  filename         = data.archive_file.control_plane.output_path
  source_code_hash = data.archive_file.control_plane.output_base64sha256
  memory_size      = 1024
  timeout          = 60

  reserved_concurrent_executions = var.max_concurrency

  environment {
    variables = {
      TABLE               = aws_dynamodb_table.main.name
      DATA_TABLE          = aws_dynamodb_table.data.name
      BUCKET              = aws_s3_bucket.apps.id
      KVS_ARN             = aws_cloudfront_key_value_store.apps.arn
      APPS_DOMAIN         = var.apps_domain
      LIMITS              = jsonencode(var.limits)
      ADMIN_IDS           = join(",", var.admin_ids)
      OIDC_ISSUER         = var.oidc_issuer
      OIDC_CLIENT_ID      = var.oidc_client_id
      SECRETS_PREFIX      = local.secrets_prefix
      OIDC_SECRET_EXPIRES = var.oidc_secret_expires == null ? "" : var.oidc_secret_expires
      KMS_KEY             = aws_kms_key.main.arn
    }
  }
  # New code can need new permissions, so those come first.
  depends_on = [aws_cloudwatch_log_group.control_plane, aws_iam_role_policy.control_plane]
}

# Public address, because Claude's connectors call from Anthropic's servers. The code requires OAuth or company login.
# It is deliberately not under apps_domain: apps must not count as the same site as the control plane.
resource "aws_lambda_function_url" "control_plane" {
  function_name      = aws_lambda_function.control_plane.function_name
  authorization_type = "NONE"
}

# A public function URL needs both permissions.
resource "aws_lambda_permission" "url" {
  statement_id           = "PublicUrl"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.control_plane.function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

resource "aws_lambda_permission" "invoke" {
  statement_id             = "PublicInvokeViaUrl"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.control_plane.function_name
  principal                = "*"
  invoked_via_function_url = true
}

# ---- Every 5 minutes: sends saved changes that did not reach CloudFront again, and erases deleted apps ----

resource "aws_cloudwatch_event_rule" "repair" {
  name                = "${var.name}-repair"
  schedule_expression = "rate(5 minutes)"
}

resource "aws_cloudwatch_event_target" "repair" {
  rule = aws_cloudwatch_event_rule.repair.name
  arn  = aws_lambda_function.control_plane.arn
}

resource "aws_lambda_permission" "repair" {
  statement_id  = "Repair"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.control_plane.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.repair.arn
}
