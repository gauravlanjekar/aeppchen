variable "region" {
  type        = string
  description = "AWS region for the control plane and app files."
}

variable "name" {
  type        = string
  default     = "aeppchen"
  description = "Prefix for resource names. Change it to run two installations in one account."
}

variable "zone_name" {
  type        = string
  description = "Route 53 hosted zone in this AWS account, for example example.com."
}

variable "apps_domain" {
  type        = string
  description = "Domain that apps live under, for example apps.example.com."
}

variable "oidc_issuer" {
  type        = string
  description = "Login provider. For Entra ID: https://login.microsoftonline.com/<tenant ID>/v2.0"
}

variable "oidc_client_id" {
  type        = string
  description = "Client ID of the app registration."
}

variable "oidc_secret_expires" {
  type        = string
  default     = null
  description = "When the client secret expires, for example 2027-06-30. Aeppchen sends reminders from 30 days before."
  validation {
    condition     = var.oidc_secret_expires == null || can(formatdate("YYYY", "${var.oidc_secret_expires}T00:00:00Z"))
    error_message = "Write the date like 2027-06-30."
  }
}

variable "table_name" {
  type        = string
  default     = null
  description = "Only after restoring a backup: the name of the restored table."
}

variable "admin_ids" {
  type        = list(string)
  default     = []
  description = "Permanent user IDs of the people who may see the admin page. For Entra ID: their object IDs."
}

variable "limits" {
  type = object({
    versionMegabytes = optional(number, 25)
    versionsPerApp   = optional(number, 20)
    draftDays        = optional(number, 7)
    appsPerPerson    = optional(number, 25)
    changesPerHour   = optional(number, 200)
    # Shared data. The last two are for one person in one app, and changes count as requests too.
    recordKilobytes     = optional(number, 100)
    recordsPerApp       = optional(number, 10000)
    dataMegabytesPerApp = optional(number, 20)
    requestsPerMinute   = optional(number, 120)
    changesPerMinute    = optional(number, 30)
  })
  default     = {}
  description = "Limits per version, app, person and record of shared data. Give only the ones to change."
  validation {
    condition     = alltrue([for v in values(var.limits) : v >= 1])
    error_message = "Every limit must be at least 1."
  }
  # DynamoDB stores at most 400 KB per item, and an item holds more than the record's data.
  validation {
    condition     = var.limits.recordKilobytes <= 350
    error_message = "recordKilobytes can be at most 350."
  }
}

variable "alert_email" {
  type        = string
  default     = null
  description = "Gets an email when something fails, and when the costs of the whole AWS account pass alert_monthly_usd. No alerts if left out."
}

variable "alert_monthly_usd" {
  type        = number
  default     = 20
  description = "Monthly amount in US dollars for the cost alert."
}

variable "alert_data_requests_per_hour" {
  type        = number
  default     = 100000
  description = "An email when apps ask for shared data more often than this in one hour. 100,000 is about 280 open apps that check every 10 seconds."
  validation {
    condition     = var.alert_data_requests_per_hour >= 1
    error_message = "alert_data_requests_per_hour must be at least 1."
  }
}

variable "max_concurrency" {
  type        = number
  default     = -1
  description = "Most requests the control plane's Lambda handles at once. -1 means no limit of its own. New AWS accounts are often too small to set this."
}

variable "data_max_concurrency" {
  type        = number
  default     = -1
  description = "Most requests the Lambda for shared data handles at once. -1 means no limit of its own: shared data can then use up the concurrency that logins need. New AWS accounts are often too small to set this."
}

variable "allow_destroy" {
  type        = bool
  default     = false
  description = "Lets terraform destroy delete every app and record. Only for test installations."
}
