# Hosted libraries. Live apps depend on every version, so never remove a file from packages/libraries/files.
locals {
  library_files = "${path.module}/../../packages/libraries/files"
  library_types = { js = "text/javascript; charset=utf-8", css = "text/css; charset=utf-8", md = "text/plain; charset=utf-8" }
}

resource "aws_s3_object" "library" {
  for_each     = fileset(local.library_files, "**")
  bucket       = aws_s3_bucket.apps.id
  key          = "lib/${each.value}"
  source       = "${local.library_files}/${each.value}"
  source_hash  = filemd5("${local.library_files}/${each.value}")
  content_type = local.library_types[reverse(split(".", each.value))[0]]
}
