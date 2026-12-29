# ---- Address and certificate ----

data "aws_route53_zone" "main" { name = var.zone_name }

resource "aws_acm_certificate" "apps" {
  provider          = aws.us_east_1
  domain_name       = "*.${var.apps_domain}"
  validation_method = "DNS"
  lifecycle { create_before_destroy = true }
}

resource "aws_route53_record" "validation" {
  for_each = {
    for o in aws_acm_certificate.apps.domain_validation_options : o.domain_name => o
  }
  zone_id = data.aws_route53_zone.main.zone_id
  name    = each.value.resource_record_name
  type    = each.value.resource_record_type
  records = [each.value.resource_record_value]
  ttl     = 300
}

resource "aws_acm_certificate_validation" "apps" {
  provider                = aws.us_east_1
  certificate_arn         = aws_acm_certificate.apps.arn
  validation_record_fqdns = [for r in aws_route53_record.validation : r.fqdn]
}

resource "aws_route53_record" "apps" {
  for_each = toset(["A", "AAAA"])
  zone_id  = data.aws_route53_zone.main.zone_id
  name     = "*.${var.apps_domain}"
  type     = each.value
  alias {
    name                   = aws_cloudfront_distribution.apps.domain_name
    zone_id                = aws_cloudfront_distribution.apps.hosted_zone_id
    evaluate_target_health = false
  }
}

# ---- Login check and version lookup ----

resource "aws_cloudfront_key_value_store" "apps" { name = var.name }

# The Lambda adds session_secret and one entry per app.
resource "aws_cloudfrontkeyvaluestore_key" "login_url" {
  key_value_store_arn = aws_cloudfront_key_value_store.apps.arn
  key                 = "login_url"
  value               = "${aws_lambda_function_url.control_plane.function_url}login"
}

resource "aws_cloudfront_function" "viewer" {
  name                         = "${var.name}-viewer"
  runtime                      = "cloudfront-js-2.0"
  code                         = file("${path.module}/../../packages/edge/viewer.js")
  key_value_store_associations = [aws_cloudfront_key_value_store.apps.arn]
  publish                      = true
  # Only after the control plane: until then it issues the old sessions, which the new check refuses.
  depends_on = [aws_lambda_function.control_plane]
}

# ---- Distribution ----

resource "aws_cloudfront_origin_access_control" "apps" {
  name                              = var.name
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

data "aws_iam_policy_document" "bucket" {
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.apps.arn}/apps/*", "${aws_s3_bucket.apps.arn}/lib/*"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.apps.arn]
    }
  }
}

resource "aws_s3_bucket_policy" "apps" {
  bucket = aws_s3_bucket.apps.id
  policy = data.aws_iam_policy_document.bucket.json
}

resource "aws_cloudfront_response_headers_policy" "apps" {
  name = var.name
  # Browsers must not keep app files: after a rollback they could go on showing the newer version.
  # CloudFront itself still caches them, which is safe because the version is part of the cached path.
  custom_headers_config {
    items {
      header   = "Cache-Control"
      value    = "no-store"
      override = true
    }
  }
  security_headers_config {
    content_security_policy {
      override = true
      content_security_policy = join("; ", [
        "default-src 'self' data: blob:",
        "script-src 'self' 'unsafe-inline'",
        "style-src 'self' 'unsafe-inline'",
        "connect-src 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
        "base-uri 'self'",
      ])
    }
    content_type_options { override = true }
    referrer_policy {
      override        = true
      referrer_policy = "no-referrer"
    }
    strict_transport_security {
      override                   = true
      access_control_max_age_sec = 31536000
    }
  }
}

# Library files never change under the same address, so browsers may keep them.
resource "aws_cloudfront_response_headers_policy" "libraries" {
  name = "${var.name}-libraries"
  custom_headers_config {
    items {
      header   = "Cache-Control"
      value    = "private, max-age=31536000, immutable"
      override = true
    }
  }
  security_headers_config {
    content_type_options { override = true }
  }
}

data "aws_cloudfront_cache_policy" "optimized" { name = "Managed-CachingOptimized" }

resource "aws_cloudfront_distribution" "apps" {
  enabled         = true
  is_ipv6_enabled = true
  comment         = var.name
  aliases         = ["*.${var.apps_domain}"]
  price_class     = "PriceClass_100"

  origin {
    origin_id                = "apps"
    domain_name              = aws_s3_bucket.apps.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.apps.id
  }

  origin {
    origin_id                = "data"
    domain_name              = trimsuffix(trimprefix(aws_lambda_function_url.data.function_url, "https://"), "/")
    origin_access_control_id = aws_cloudfront_origin_access_control.data.id
    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  default_cache_behavior {
    target_origin_id           = "apps"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.optimized.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.apps.id
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.viewer.arn
    }
  }

  ordered_cache_behavior {
    path_pattern               = "/_aeppchen/lib/*"
    target_origin_id           = "apps"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.optimized.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.libraries.id
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.viewer.arn
    }
  }

  # Shared data, answered by the Lambda in data.tf. The smallest set of methods with PUT and DELETE is all seven.
  ordered_cache_behavior {
    path_pattern               = "/_aeppchen/data/*"
    target_origin_id           = "data"
    viewer_protocol_policy     = "https-only"
    allowed_methods            = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods             = ["GET", "HEAD"]
    cache_policy_id            = aws_cloudfront_cache_policy.data.id
    origin_request_policy_id   = data.aws_cloudfront_origin_request_policy.all_but_host.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.apps.id
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.viewer.arn
    }
  }

  # For the whole distribution, app files too. Otherwise CloudFront repeats an error for 10 seconds. Without an error page, the reply itself stays as it is.
  dynamic "custom_error_response" {
    for_each = toset([400, 403, 404, 405, 500, 502, 503, 504])
    content {
      error_code            = custom_error_response.value
      error_caching_min_ttl = 0
    }
  }

  restrictions {
    geo_restriction { restriction_type = "none" }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.apps.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}
