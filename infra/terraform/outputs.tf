output "connector_url" { value = "${aws_lambda_function_url.control_plane.function_url}mcp" }
output "redirect_uri" { value = "${aws_lambda_function_url.control_plane.function_url}auth/callback" }
output "secret_param" { value = local.secret_param }
output "log_group" { value = aws_cloudwatch_log_group.control_plane.name }
output "admin_url" { value = "${aws_lambda_function_url.control_plane.function_url}admin" }
