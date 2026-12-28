# Four APIs for the check-in to find in an empty account. They have no routes and
# no schema, so they answer nothing and cost nothing. `scripts/aws-fargate.sh up
# examples` creates them, and a plain `up` deletes them again.

resource "aws_apigatewayv2_api" "example_checked_in" {
  count = var.examples ? 1 : 0

  name          = "example-docs-search"
  protocol_type = "HTTP"

  tags = {
    Owner   = "platform-team"
    Purpose = "Example of an MCP server that has checked in"
    Kind    = "mcp"
  }
}

resource "aws_apigatewayv2_api" "example_unknown" {
  count = var.examples ? 1 : 0

  name          = "example-forgotten-api"
  protocol_type = "HTTP"
}

resource "aws_appsync_graphql_api" "example_with_key" {
  count = var.examples ? 1 : 0

  name                = "example-prices"
  authentication_type = "API_KEY" # there is no key, so nobody gets in

  tags = {
    Owner   = "platform-team"
    Purpose = "Example of a GraphQL API that has checked in"
  }
}

resource "aws_appsync_api" "example_events" {
  count = var.examples ? 1 : 0

  name = "example-order-events"

  event_config {
    auth_provider {
      auth_type = "AWS_IAM"
    }
    connection_auth_mode {
      auth_type = "AWS_IAM"
    }
    default_publish_auth_mode {
      auth_type = "AWS_IAM"
    }
    default_subscribe_auth_mode {
      auth_type = "AWS_IAM"
    }
  }

  tags = {
    Owner   = "platform-team"
    Purpose = "Example of an Event API that has checked in"
  }
}
