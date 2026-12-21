# IRSA role for Kyverno's admission controller to read images from ECR.
#
# aws/policies/verify-image-evidence.yaml verifies each services-* image's
# Cosign signature and quality-evidence attestation at admission. Both live in
# ECR next to the image, so Kyverno must pull them. Without this role every
# verification ends in a registry auth error, not a pass or a fail. Modeled on
# aws_iam_role.litellm_bedrock: one exact ServiceAccount (the chart's default
# name), read-only, scoped to this cluster's repositories.

resource "aws_iam_role" "kyverno_ecr_read" {
  name = "${var.cluster_name}-kyverno-ecr-read"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Principal = {
        Federated = module.eks.oidc_provider_arn
      }
      Action = "sts:AssumeRoleWithWebIdentity"
      Condition = {
        StringEquals = {
          "${module.eks.oidc_provider}:aud" = "sts.amazonaws.com"
          "${module.eks.oidc_provider}:sub" = "system:serviceaccount:kyverno:kyverno-admission-controller"
        }
      }
    }]
  })

  tags = {
    "idp:component"   = "kyverno"
    "idp:cost-center" = "platform"
  }
}

resource "aws_iam_role_policy" "kyverno_ecr_read" {
  name = "${var.cluster_name}-kyverno-ecr-read"
  role = aws_iam_role.kyverno_ecr_read.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # GetAuthorizationToken has no resource-level scoping.
        Sid      = "EcrAuth"
        Effect   = "Allow"
        Action   = ["ecr:GetAuthorizationToken"]
        Resource = "*"
      },
      {
        Sid    = "EcrReadClusterRepos"
        Effect = "Allow"
        Action = [
          "ecr:BatchGetImage",
          "ecr:GetDownloadUrlForLayer",
          "ecr:BatchCheckLayerAvailability",
          "ecr:DescribeImages",
        ]
        Resource = "arn:aws:ecr:*:*:repository/${var.cluster_name}/*"
      },
    ]
  })
}
