# Node.js To-Do App

A simple To-Do web application built with Node.js, Express, and EJS, fully containerized. Run it locally with Docker Compose, or deploy it to **AWS ECS Fargate** — manually with the AWS CLI or automatically with **GitHub Actions**.

> **Database:** todos are stored in **PostgreSQL** — locally in a Docker Compose container, on AWS in **Amazon RDS**.
> Setup, configuration and the RDS console guide: **[RDS_SETUP.md](RDS_SETUP.md)**.

## Table of Contents
- [Local Development](#local-development)
- [Docker Setup](#docker-setup)
- [AWS Architecture](#aws-architecture)
- [Prerequisites](#prerequisites)
- [AWS Setup Guide](#aws-setup-guide) (ECS + RDS PostgreSQL, Steps 1–11)
- [RDS details, local database, checking data](RDS_SETUP.md)
- [Manual Deployment](#manual-deployment)
- [GitHub Actions CI/CD](#github-actions-cicd)
- [Environment Variables](#environment-variables)
- [Troubleshooting](#troubleshooting)

---

## Local Development

### Quick Start (local test database)

For local testing you do **not** need RDS: Docker Compose starts a local PostgreSQL container
(**`postgres:18.6-alpine`**) and creates the database for you on first start.

1. Create `.env` from the template and adjust the values if you want (`.env` is git-ignored):
   ```bash
   cp .env.example .env
   ```
   Values used for the local database (`compose.yaml` reads them from `.env`):

   | Variable | Local value | Used for |
   |----------|-------------|----------|
   | `POSTGRES_IMAGE` | `postgres:18.6-alpine` | image of the local database container |
   | `DB_NAME` | `todo` | database created on first start |
   | `DB_USER` | `todo` | database user created on first start |
   | `DB_PASSWORD` | `todo-local-only` | password of that user (local only — never use it on RDS) |
   | `DB_HOST` | `db` | Compose service name of the database |
   | `DB_PORT` | `5432` | port inside the Compose network (from your PC: `5433`) |
   | `DB_SSL` | `disable` | the local container has no TLS |

2. Check the values:
   ```bash
   npm run check-env
   ```
3. Start the app and the database:
   ```bash
   docker compose up -d --build      # app + local PostgreSQL
   docker compose ps                 # db "healthy", app "running"
   ```

The app will be available at `http://localhost:3000` (health: `/health`). The `todos` table is created by the app.
Data is kept in the volume `todo-pgdata`; `docker compose down -v` removes it. `DB_NAME` / `DB_USER` / `DB_PASSWORD`
are only applied when the volume is created — after changing them, remove the volume and start again.

Connect to the local database from your PC (psql, pgAdmin, DBeaver): host `localhost`, port **`5433`**, database/user/password
from `.env`, or `docker compose exec db psql -U todo -d todo`.

Running `npm start` directly on your PC (without the app container): keep `docker compose up -d db` running and set
`DB_HOST=localhost` and `DB_PORT=5433` in your shell — see [RDS_SETUP.md](RDS_SETUP.md#1-run-locally-with-docker-compose).

### Requirements
- Node.js 20+
- npm or yarn

---

## Docker Setup

### Build Docker Image

```bash
docker build -t todo-web-app .
```

### Run Docker Container

> The container needs a PostgreSQL database (`DB_*` variables). Easiest: `docker compose up -d --build` (see [RDS_SETUP.md](RDS_SETUP.md)). The plain `docker run` below only works with `-e DB_HOST=... -e DB_USER=... -e DB_PASSWORD=... -e DB_NAME=...` added.

```bash
docker run -p 3000:3000 todo-web-app
```

The app will be available at `http://localhost:3000`

### Verify Container

```bash
docker ps
```

---

## AWS Architecture

The application runs on **ECS Fargate** behind an
**Application Load Balancer** and stores its data in **Amazon RDS for PostgreSQL**:

```
GitHub Actions (push to main)  or  manual (AWS CLI)
  ─► build image ─► push to ECR ─► register task definition ─► update ECS service ──────────────────────────┐
                                                                                                            │
Internet ─► Application Load Balancer :80 ─► ECS Fargate service "todo-web-app-service1" (container :3000) ◄┘
                                                  │  TLS :5432                       ▲ DB_USER / DB_PASSWORD at task start
                                                  ▼                                  │
                                       Amazon RDS for PostgreSQL "todo-db"     AWS Secrets Manager (secret managed by RDS)
```

### Components Overview

| Component | Purpose | Config File |
|-----------|---------|-------------|
| **GitHub Actions** | Builds the image, pushes it to ECR, registers the task definition and updates the ECS service on every push to `main` | `.github/workflows/deploy-ecs.yml` |
| **ECS Fargate** | Runs containerized application | `task-definition.json` |
| **ECR** | Stores Docker images | AWS Console |
| **RDS for PostgreSQL** | Stores the todos (table `todos`, created by the app on first start) | AWS Console |
| **Secrets Manager** | Holds the database user/password (created and rotated by RDS), injected into the container | `task-definition.json` (`secrets`) |
| **CloudWatch Logs** | Application logs (`/ecs/todo-web-app`) | `task-definition.json` |

---

## Prerequisites

Before deploying to AWS, make sure you have:

1. **AWS Account** with appropriate permissions; region used below: **ap-southeast-1 (Singapore)**
2. **VPC** with subnets in **at least 2 Availability Zones** (the ALB and the RDS subnet group both need 2 AZs) — the default VPC works
3. **Docker** and **AWS CLI v2** on your machine (for manual builds and checks)

Order of the steps below: network/security groups → database → permissions → registry/logs → cluster → task definition → load balancer → service → verify. After that, deploy new versions [manually](#manual-deployment) or with [GitHub Actions](#github-actions-cicd).

---

## AWS Setup Guide

### Step 1: Create the ECS Task Execution Role

1. Go to [IAM Console](https://console.aws.amazon.com/iam/home) → **Roles** → **Create role** → trusted entity: **Elastic Container Service** → **Elastic Container Service Task**
2. Attach policy: **`AmazonECSTaskExecutionRolePolicy`** (pull images from ECR **and** write CloudWatch logs)
3. Name it `ecsTaskExecutionRole` → **Create role**
4. The permission to read the database secret is added in [Step 4](#step-4-allow-ecs-to-read-the-database-secret) (the secret exists only after Step 3).

### Step 2: Create Security Groups

**EC2 → Security Groups → Create security group** (all in the same VPC):

| Name | Inbound rule | Used by |
|------|--------------|---------|
| `todo-alb-sg` | HTTP **80** from `0.0.0.0/0` | Application Load Balancer |
| `todo-tasks-sg` | Custom TCP **3000** from **`todo-alb-sg`** | ECS tasks |
| `todo-db-sg` | PostgreSQL **5432** from **`todo-tasks-sg`** | RDS database |

Outbound: keep the default (all). Result: the internet can reach only the load balancer, the load balancer only the tasks,
and only the tasks can reach the database.

### Step 3: Create the RDS PostgreSQL Database

1. Go to [Amazon RDS Console](https://console.aws.amazon.com/rds/home) → **Databases** → **Create database**
2. **Standard create** → Engine **PostgreSQL** → Engine version: latest **PostgreSQL 18.x**
3. Templates: **Free tier** (if offered) or **Dev/Test** → Availability: **Single-AZ DB instance**
4. Settings:
   - **DB instance identifier**: `todo-db`
   - **Master username**: `todoadmin`
   - **Credentials management**: **Managed in AWS Secrets Manager** (RDS generates, stores and rotates the password)
5. Instance configuration: **Burstable classes** → **db.t4g.micro** · Storage: **gp3, 20 GiB**
6. Connectivity:
   - **Don't connect to an EC2 compute resource**
   - **VPC**: your VPC · **DB subnet group**: Create new
   - **Public access**: **No**
   - **VPC security group**: Choose existing → **`todo-db-sg`** (remove `default`)
7. **Additional configuration** → **Initial database name**: **`todo`** (required — the app connects to this database) ·
   Backup retention 1–7 days
8. **Create database** → wait for Status **Available** (≈ 10–15 min)
9. Write down two values (needed in Steps 4 and 8 and for every deployment):
   - **Endpoint** (Connectivity & security tab), e.g. `todo-db.abc123xyz.ap-southeast-1.rds.amazonaws.com` → `DB_HOST`
   - **Master credentials ARN** (Configuration tab; also in Secrets Manager as `rds!db-...`) → `DB_SECRET_ARN`

The app creates the `todos` table itself on first start. TLS is enforced by RDS; the app connects with `DB_SSL=verify-full`
using the Amazon RDS CA bundle that the `Dockerfile` puts into the image.

### Step 4: Allow ECS to Read the Database Secret

**IAM → Roles → `ecsTaskExecutionRole` → Add permissions → Create inline policy → JSON**:
```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": "secretsmanager:GetSecretValue",
    "Resource": "<DB_SECRET_ARN from Step 3>"
  }]
}
```
Policy name: `read-todo-db-secret` → **Create policy**.

### Step 5: Create ECR Repository and Log Group

1. Go to [Amazon ECR Console](https://console.aws.amazon.com/ecr/home) → **Create repository** → name `todo-web-app` → **Create repository**
2. Go to **CloudWatch → Log groups → Create log group** → name **`/ecs/todo-web-app`** (retention e.g. 7 days)
   (the task definition sends logs there; the execution role can write to it but not create it)

### Step 6: Create ECS Cluster

1. Go to [Amazon ECS Console](https://console.aws.amazon.com/ecs/home)
2. Click **Create cluster**
3. **Cluster name**: `todo-app-cluster`
4. **Infrastructure**: Select **AWS Fargate**
5. Click **Create**

### Step 7: Build and Push the First Image

```bash
aws ecr get-login-password --region ap-southeast-1 | \
  docker login --username AWS --password-stdin YOUR_ACCOUNT_ID.dkr.ecr.ap-southeast-1.amazonaws.com
docker build --platform linux/amd64 -t YOUR_ACCOUNT_ID.dkr.ecr.ap-southeast-1.amazonaws.com/todo-web-app:v1 .
docker push YOUR_ACCOUNT_ID.dkr.ecr.ap-southeast-1.amazonaws.com/todo-web-app:v1
```
(Later versions are deployed with [Manual Deployment](#manual-deployment) or [GitHub Actions](#github-actions-cicd), both with a timestamp tag.)

### Step 8: Create ECS Task Definition

1. Go to [Task Definitions](https://console.aws.amazon.com/ecs/home#/taskDefinitions) → **Create new task definition**
2. Fill in:
   - **Family name**: `todo-web-app-task`
   - **Launch type**: AWS Fargate · **OS/Architecture**: Linux/X86_64 · **CPU** .25 vCPU · **Memory** .5 GB
   - **Task execution role**: `ecsTaskExecutionRole`
   - **Container name**: `nodejs-todoapp`
   - **Image**: `<AWS_ACCOUNT_ID>.dkr.ecr.ap-southeast-1.amazonaws.com/todo-web-app:v1`
   - **Container port**: `3000` (TCP)
   - **Environment variables** (key / value):

     | Key | Value type | Value |
     |-----|------------|-------|
     | `DB_HOST` | Value | `<DB_HOST from Step 3>` |
     | `DB_PORT` | Value | `5432` |
     | `DB_NAME` | Value | `todo` |
     | `DB_SSL` | Value | `verify-full` |
     | `DB_USER` | **ValueFrom** | `<DB_SECRET_ARN>:username::` |
     | `DB_PASSWORD` | **ValueFrom** | `<DB_SECRET_ARN>:password::` |

   - **Health check**: command `CMD-SHELL, wget -q -O /dev/null http://127.0.0.1:3000/health || exit 1`, interval 30, timeout 5, retries 3, start period 30
   - **Log collection**: Amazon CloudWatch, log group `/ecs/todo-web-app`
3. Click **Create**

**Or use the provided `task-definition.json`**: it contains `$...` placeholders (account, region, image, family,
`DB_HOST`, `DB_SECRET_ARN`). [Manual Deployment](#manual-deployment) shows how to fill and register it; GitHub Actions does it automatically.

### Step 9: Create the Load Balancer

1. **EC2 → Target Groups → Create target group**: target type **IP addresses**, name `todo-tg-1`, protocol **HTTP**, port **3000**,
   your VPC, health check path **`/health`** (returns 200 only when the database answers) → do not register targets → **Create**
2. **EC2 → Load Balancers → Create → Application Load Balancer**: name `todo-alb`, **Internet-facing**, your VPC, **2 public
   subnets**, security group **`todo-alb-sg`**, listener **HTTP:80 → forward to `todo-tg-1`** → **Create**

### Step 10: Create ECS Service

1. Go to your **ECS Cluster** → **Services** → **Create**
2. Fill in:
   - **Launch type**: Fargate
   - **Task definition**: `todo-web-app-task` (latest revision)
   - **Service name**: `todo-web-app-service1`
   - **Desired count**: 1 (try 2 later: both tasks share the same data in RDS)
   - **Deployment type**: **Rolling update** (required by `aws ecs update-service` and the GitHub Actions workflow)
   - **VPC**: your VPC · **Subnets**: public subnets with **Public IP turned on** (or private subnets with a NAT Gateway) —
     tasks must reach ECR, CloudWatch Logs and **Secrets Manager** when they start
   - **Security group**: **`todo-tasks-sg`** only
   - **Load balancing**: Application Load Balancer → existing `todo-alb` → listener 80 → target group `todo-tg-1`
3. Click **Create service** → wait until the task is **Running** and the target is **healthy**

### Step 11: Verify

1. Open `http://<todo-alb DNS name>` → add, complete and delete todos
2. `http://<todo-alb DNS name>/health` → `{"status":"ok","database":"up","host":"ip-10-..."}`
3. **Data survives deployments:** service → **Update service → Force new deployment** → todos are still there after the new task starts
4. **CloudWatch → Log groups → `/ecs/todo-web-app`** → `Connected to PostgreSQL database "todo" (PostgreSQL 18.x ...)`
5. Look at the rows in the database: [RDS_SETUP.md → Look at the data](RDS_SETUP.md#look-at-the-data)

---

## Manual Deployment

Deploy a new version from your PC with Docker and the AWS CLI. Complete Steps 1–10 of the [AWS Setup Guide](#aws-setup-guide) first.
[GitHub Actions](#github-actions-cicd) runs the same three steps automatically.

The commands are for bash (Linux, macOS, or Git Bash/WSL on Windows).

### 1. Build and push the image

```bash
ACCOUNT_ID=YOUR_ACCOUNT_ID
REGION=ap-southeast-1
REGISTRY=$ACCOUNT_ID.dkr.ecr.$REGION.amazonaws.com
TAG=$(date +%Y%m%d%H%M%S)

aws ecr get-login-password --region $REGION | docker login --username AWS --password-stdin $REGISTRY
docker build --platform linux/amd64 -t $REGISTRY/todo-web-app:$TAG .
docker push $REGISTRY/todo-web-app:$TAG
```

### 2. Register a new task definition revision

**Console:** go to **ECS → Task definitions → `todo-web-app-task` → Create new revision**. Change the image tag to `$TAG` and keep
the `DB_*` variables from Step 8.

**CLI:** fill the placeholders in `task-definition.json` and register it. Run `set +H` first: the secret ARN contains `!`, which
interactive bash would otherwise expand inside double quotes.
```bash
set +H
sed -e "s|\$AWS_ACCOUNT_ID|$ACCOUNT_ID|g" -e "s|\$AWS_DEFAULT_REGION|$REGION|g" \
    -e "s|\$IMAGE_REPO_NAME|todo-web-app|g" -e "s|\$IMAGE_TAG|$TAG|g" -e "s|\$TASK_DEF_FAMILY|todo-web-app-task|g" \
    -e "s|\$DB_HOST|<DB_HOST>|g" -e "s|\$DB_SECRET_ARN|<DB_SECRET_ARN>|g" task-definition.json > task-definition-temp.json
aws ecs register-task-definition --cli-input-json file://task-definition-temp.json --region $REGION
```
`task-definition-temp.json` is git-ignored.

### 3. Update the ECS service

```bash
aws ecs update-service --cluster todo-app-cluster --service todo-web-app-service1 \
  --task-definition todo-web-app-task --region $REGION          # latest revision
aws ecs wait services-stable --cluster todo-app-cluster --services todo-web-app-service1 --region $REGION
```
Then open `http://<todo-alb DNS name>/health`.

To **roll back**, run the same `update-service` command with `--task-definition todo-web-app-task:<previous revision>`.

---

## GitHub Actions CI/CD

[.github/workflows/deploy-ecs.yml](.github/workflows/deploy-ecs.yml) deploys automatically on every **push to `main`**
(it skips pushes that only change `*.md`, `lab-note` or `.env.example`). You can also start it by hand: **Actions → Deploy to Amazon ECS →
Run workflow**.

```
push to main ─► check variables ─► log in to AWS (OIDC or keys) ─► build image (linux/amd64)
             ─► push to ECR  :<yyyymmddHHMMSS>-<sha>  and  :latest
             ─► fill task-definition.json ─► register new task definition revision
             ─► update ECS service todo-web-app-service1 ─► wait until the service is stable (max 15 min)
```

It runs the same steps as [Manual Deployment](#manual-deployment), automatically, using the same `task-definition.json` template.

### Checklist

| # | What | Where |
|---|------|-------|
| 1 | AWS resources: `ecsTaskExecutionRole` + secret policy, security groups, RDS, ECR repo, log group, cluster, ALB, ECS service (**rolling update**) | [AWS Setup Guide](#aws-setup-guide) Steps 1–10 |
| 2 | An IAM role (OIDC) or IAM user (access keys) that GitHub uses to deploy | [1. Let GitHub log in to AWS](#1-let-github-log-in-to-aws) |
| 3 | Repository **secrets**: AWS credentials | [2. Add secrets in GitHub](#2-add-secrets-in-github) |
| 4 | Repository **variables**: `DB_HOST`, `DB_SECRET_ARN` (+ optional names) | [3. Add variables in GitHub](#3-add-variables-in-github) |
| 5 | GitHub Actions allowed in the repository | [4. Check the Actions settings](#4-check-the-actions-settings) |
| 6 | Push to `main` | [5. Deploy and verify](#5-deploy-and-verify) |

> Add the secrets and variables **before** you push the workflow file. If you push first, the first run stops at
> **Check required variables**. Add the values and then click **Re-run jobs**.

### 1. Let GitHub log in to AWS

#### Option A: OIDC role (recommended, no stored keys)

1. **IAM → Identity providers → Add provider** → **OpenID Connect**
   - Provider URL: `https://token.actions.githubusercontent.com`
   - Audience: `sts.amazonaws.com`
   - (Each AWS account needs only one of these providers. Skip this step if it already exists.)
2. **IAM → Roles → Create role** → **Web identity** → Identity provider `token.actions.githubusercontent.com`,
   Audience `sts.amazonaws.com`, GitHub organization = **your GitHub user or org name**, GitHub repository `nodejs-todoapp`,
   GitHub branch `main` → skip the permissions page → name **`github-actions-todo-deploy`** → **Create role**.

   The trust policy the console creates should look like this (**Trust relationships** tab). The `sub` value is
   case-sensitive and must match the repository exactly:
   ```json
   {
     "Version": "2012-10-17",
     "Statement": [{
       "Effect": "Allow",
       "Principal": { "Federated": "arn:aws:iam::<ACCOUNT_ID>:oidc-provider/token.actions.githubusercontent.com" },
       "Action": "sts:AssumeRoleWithWebIdentity",
       "Condition": {
         "StringEquals": {
           "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
           "token.actions.githubusercontent.com:sub": "repo:<GITHUB_OWNER>/nodejs-todoapp:ref:refs/heads/main"
         }
       }
     }]
   }
   ```
3. Role → **Add permissions → Create inline policy → JSON**. Paste the [deploy policy](#deploy-policy) below → name
   `todo-deploy` → **Create policy**.
4. Copy the **role ARN**, for example `arn:aws:iam::<ACCOUNT_ID>:role/github-actions-todo-deploy`. You need it for the `AWS_ROLE_ARN` secret.

#### Option B: IAM user with access keys

1. **IAM → Users → Create user** → name `github-actions-todo-deploy` (no console access).
2. Attach the [deploy policy](#deploy-policy) below as an inline policy.
3. User → **Security credentials → Create access key** → **Application running outside AWS**. Copy the
   **Access key ID** and the **Secret access key**. AWS shows the secret key only once.

#### Deploy policy

Replace `<ACCOUNT_ID>`. If you change `AWS_REGION` or `ECR_REPOSITORY`, change the ECR ARN to match.
```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": "ecr:GetAuthorizationToken", "Resource": "*" },
    { "Effect": "Allow",
      "Action": ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:CompleteLayerUpload",
                 "ecr:InitiateLayerUpload", "ecr:PutImage", "ecr:UploadLayerPart"],
      "Resource": "arn:aws:ecr:ap-southeast-1:<ACCOUNT_ID>:repository/todo-web-app" },
    { "Effect": "Allow",
      "Action": ["ecs:RegisterTaskDefinition", "ecs:DescribeTaskDefinition",
                 "ecs:UpdateService", "ecs:DescribeServices"],
      "Resource": "*" },
    { "Effect": "Allow", "Action": "iam:PassRole",
      "Resource": "arn:aws:iam::<ACCOUNT_ID>:role/ecsTaskExecutionRole",
      "Condition": { "StringEquals": { "iam:PassedToService": "ecs-tasks.amazonaws.com" } } }
  ]
}
```
If you later add a `taskRoleArn` to `task-definition.json`, add that role's ARN to the `iam:PassRole` statement.

### 2. Add secrets in GitHub

Go to your repository on GitHub → **Settings** → **Secrets and variables** → **Actions** → **Secrets** tab →
**New repository secret**. Enter the **Name** and the **Secret** value, then click **Add secret**. Repeat for each secret.

| Name | Value | When |
|------|-------|------|
| `AWS_ROLE_ARN` | `arn:aws:iam::<ACCOUNT_ID>:role/github-actions-todo-deploy` | Option A (OIDC) |
| `AWS_ACCESS_KEY_ID` | access key ID of the IAM user | Option B only |
| `AWS_SECRET_ACCESS_KEY` | secret access key of the IAM user | Option B only |

- Set **either** `AWS_ROLE_ARN` **or** the two keys. If `AWS_ROLE_ARN` is set, the workflow uses it and ignores the keys.
- GitHub hides secret values in the logs. After you save a secret you cannot see it again; you can only replace it.

### 3. Add variables in GitHub

Same page → **Variables** tab → **New repository variable**. Enter the **Name** and **Value**, then click **Add variable**.

**Required**: the run fails at *Check required variables* if either one is missing.

| Name | Example value | Where to find it |
|------|---------------|------------------|
| `DB_HOST` | `todo-db.abc123xyz.ap-southeast-1.rds.amazonaws.com` | RDS → Databases → `todo-db` → **Connectivity & security** → *Endpoint*. Enter the host name only: no port and no `postgres://` prefix. |
| `DB_SECRET_ARN` | `arn:aws:secretsmanager:ap-southeast-1:<ACCOUNT_ID>:secret:rds!db-1a2b3c4d-AbCdEf` | RDS → `todo-db` → **Configuration** → *Master credentials ARN* (or Secrets Manager → `rds!db-...` → *Secret ARN*). Use the full ARN, including the 6-character suffix. |

**Optional**: set these only if your AWS names differ from the defaults. They must match what you created in Steps 5, 6, 8 and 10.

| Name | Default | Must match |
|------|---------|------------|
| `AWS_REGION` | `ap-southeast-1` | region of ECR, ECS and RDS |
| `ECR_REPOSITORY` | `todo-web-app` | ECR repository (Step 5) |
| `ECS_CLUSTER` | `todo-app-cluster` | ECS cluster (Step 6) |
| `ECS_SERVICE` | `todo-web-app-service1` | ECS service (Step 10) |
| `TASK_DEF_FAMILY` | `todo-web-app-task` | task definition family (Step 8) |

The database values are **variables**, not secrets, because they are not sensitive. `DB_SECRET_ARN` only points to the
secret. ECS reads the user name and password from Secrets Manager when a task starts, so the password never reaches
GitHub. Variables are shown in plain text in the logs and the run summary.

The workflow does not read these values from variables. To change them, edit the files:

| Value | Fixed in |
|-------|----------|
| Container name `nodejs-todoapp` | `CONTAINER_NAME` in the workflow **and** `containerDefinitions[0].name` in `task-definition.json` |
| Execution role `ecsTaskExecutionRole` | `executionRoleArn` in `task-definition.json` (and the `iam:PassRole` resource) |
| Log group `/ecs/todo-web-app`, `DB_NAME=todo`, `DB_SSL=verify-full`, CPU/memory | `task-definition.json` |

#### Or set everything with the GitHub CLI

```bash
gh auth login                                   # once
gh secret set AWS_ROLE_ARN --body "arn:aws:iam::<ACCOUNT_ID>:role/github-actions-todo-deploy"
# Option B instead: gh prompts for the value, so it does not end up in your shell history
#   gh secret set AWS_ACCESS_KEY_ID
#   gh secret set AWS_SECRET_ACCESS_KEY

gh variable set DB_HOST       --body "todo-db.abc123xyz.ap-southeast-1.rds.amazonaws.com"
gh variable set DB_SECRET_ARN --body 'arn:aws:secretsmanager:ap-southeast-1:<ACCOUNT_ID>:secret:rds!db-1a2b3c4d-AbCdEf'
# optional: gh variable set ECS_SERVICE --body "my-service"

gh secret list && gh variable list              # check
```
Use **single quotes** around the secret ARN. It contains `!`, which bash would otherwise expand. Single quotes also work in PowerShell.
Run the commands inside the repository folder, or add `--repo <owner>/nodejs-todoapp`.

### 4. Check the Actions settings

**Settings → Actions → General**:
- **Actions permissions**: *Allow all actions and reusable workflows*. If you restrict actions, allow at least
  `actions/*`, `aws-actions/*` and `docker/*`.
- **Workflow permissions**: the default is fine. The workflow sets its own permissions (`contents: read`,
  `id-token: write` for OIDC).
- In an **organization** repository, an org admin may need to allow Actions and OIDC for the repository.

### 5. Deploy and verify

```bash
git push origin main
```
Or go to **Actions → Deploy to Amazon ECS → Run workflow** (branch `main`).

1. Watch the run in the **Actions** tab. It turns green only when the new task is running and healthy.
2. The **run summary** shows the image tag, the cluster/service and the new task definition revision.
3. Check `http://<todo-alb DNS name>/health`. It should return `{"status":"ok","database":"up",...}`.
4. ECR now contains `:<timestamp>-<sha>` and `:latest`, and the ECS service shows a new task definition revision.

If two pushes come in quickly, the second run waits for the first one to finish; it does not cancel it.

**Roll back** to the previous revision:
```bash
aws ecs update-service --cluster todo-app-cluster --service todo-web-app-service1 \
  --task-definition todo-web-app-task:<previous revision> --region ap-southeast-1
```
You can also open an older successful run and click **Re-run all jobs**. That rebuilds and deploys the commit from that run.

> The workflow needs an ECS service with the **Rolling update** deployment type (Step 10).

### Workflow troubleshooting

| Error in the Actions log | Fix |
|--------------------------|-----|
| `Repository variable DB_HOST is not set` (or `DB_SECRET_ARN`) | Add the variable on the **Variables** tab ([section 3](#3-add-variables-in-github)). Check that you added it as a *variable*, not a *secret*, and that the name is spelled exactly. |
| `Not authorized to perform sts:AssumeRoleWithWebIdentity` | The trust policy `sub` does not match `repo:<owner>/<repo>:ref:refs/heads/main` (case-sensitive), or the audience is not `sts.amazonaws.com` |
| `Credentials could not be loaded` / `Could not load credentials from any providers` | No `AWS_ROLE_ARN` secret and no access keys, or a typo in a secret name |
| `The security token included in the request is invalid` | Wrong or deactivated access key (Option B) |
| `not authorized to perform: ecr:InitiateLayerUpload` / `repository ... does not exist` | The ECR repository is missing (Step 5), or the repository name or region does not match the policy and `ECR_REPOSITORY` / `AWS_REGION` |
| `not authorized to perform: iam:PassRole` | The `iam:PassRole` statement is missing, or it names a different role than `executionRoleArn` |
| `Unreplaced placeholder in task definition` | `task-definition.json` has a new `$VARIABLE` that the *Render task definition* step does not replace. Add it to the `sed` command. |
| `ClusterNotFoundException` / `ServiceNotFoundException` | `ECS_CLUSTER`, `ECS_SERVICE` or `AWS_REGION` does not match AWS |
| Error about the `CODE_DEPLOY` deployment controller | The service was created with blue/green deployments. Recreate it with **Rolling update** (Step 10). |
| Timeout while *waiting for service stability* | The new task does not start or is unhealthy. Check **ECS → service → Events** and CloudWatch `/ecs/todo-web-app`, then see [Database (RDS) Issues](#database-rds-issues). |

---

## Environment Variables

### Application (container)

| Variable | Local (Docker Compose / `.env`) | AWS (`task-definition.json`) | Purpose |
|----------|--------------------------------|------------------------------|---------|
| `DB_HOST` | `db` | RDS endpoint | database host |
| `DB_PORT` | `5432` (from your PC: `5433`) | `5432` | database port |
| `DB_NAME` | `todo` | `todo` | database name |
| `DB_USER` | `todo` | from Secrets Manager (`DB_SECRET_ARN`, key `username`) | database user |
| `DB_PASSWORD` | `todo-local-only` | from Secrets Manager (`DB_SECRET_ARN`, key `password`) | database password |
| `DB_SSL` | `disable` | `verify-full` | TLS mode |
| `DB_POOL_MAX` | `5` | `5` | max connections per task |
| `PORT` | `3000` | `3000` | HTTP port of the app |

Check the local values with `npm run check-env`. More details: [RDS_SETUP.md](RDS_SETUP.md#environment-variables).

### Deployment placeholders (`task-definition.json`)

| Placeholder | Example | Manual deployment | GitHub Actions |
|-------------|---------|-------------------|----------------|
| `$AWS_ACCOUNT_ID` | `123456789012` | `ACCOUNT_ID` in the `sed` command | read from the AWS login |
| `$AWS_DEFAULT_REGION` | `ap-southeast-1` | `REGION` | variable `AWS_REGION` |
| `$IMAGE_REPO_NAME` | `todo-web-app` | in the `sed` command | variable `ECR_REPOSITORY` |
| `$IMAGE_TAG` | `20261126103000` | `TAG` | `<timestamp>-<commit sha>` |
| `$TASK_DEF_FAMILY` | `todo-web-app-task` | in the `sed` command | variable `TASK_DEF_FAMILY` |
| `$DB_HOST` | RDS endpoint | in the `sed` command | variable `DB_HOST` |
| `$DB_SECRET_ARN` | `arn:aws:secretsmanager:...:secret:rds!db-...` | in the `sed` command | variable `DB_SECRET_ARN` |

---

## Troubleshooting

### ECS Service Issues

**Error: `Service failed to stabilize`**
- Check ECS task logs in CloudWatch
- Verify security group allows port 3000
- Ensure VPC/subnet configuration is correct

**Error: `ImagePullBackOff`**
- Verify ECR repository exists and image is pushed
- Check `ecsTaskExecutionRole` has ECR read permissions
- Verify task definition image URI is correct

### Database (RDS) Issues

| Log message (`/ecs/todo-web-app`) or task error | Fix |
|---|---|
| `ResourceInitializationError: unable to pull secrets` | Step 4 policy missing/wrong ARN, or tasks cannot reach Secrets Manager (public IP / NAT) |
| `Missing environment variable DB_HOST` | task definition revision without the `DB_*` variables (Step 8) |
| `Database not reachable ... ETIMEDOUT` | `todo-db-sg` must allow 5432 from `todo-tasks-sg`; RDS in the same VPC |
| `password authentication failed` | wrong secret ARN, or password rotated → **Force new deployment** (secrets are read at task start) |
| `database "todo" does not exist` | "Initial database name" was empty in Step 3 → create database `todo` |
| `unable to verify the first certificate` | image built before the RDS CA bundle was added → rebuild |
| Target group: unhealthy (503 on `/health`) | the task cannot reach the database — see the lines above |

More: [RDS_SETUP.md → Troubleshooting](RDS_SETUP.md#troubleshooting).

### Health Check Issues

**Error: `curl: (7) Failed to connect to localhost port 3000`**
- Verify application is running: `docker ps`
- Check application logs: `docker logs <container_id>`
- Ensure port 3000 is exposed in task definition

---

## Application Architecture

- **Framework**: Express.js
- **Template Engine**: EJS
- **Port**: 3000
- **Features**:
  - Add todo items
  - Mark todos as completed
  - Delete todos
  - Data stored in PostgreSQL (Amazon RDS on AWS, a container locally) — survives restarts and deployments
  - `/health` endpoint (checks the database)

## Next Steps

1. Clone this repository
2. Run it locally: `cp .env.example .env`, then `docker compose up -d --build` ([Local Development](#local-development))
3. Create the AWS resources, including the RDS database (Steps 1–10), and verify them (Step 11)
4. Deploy new versions [manually](#manual-deployment) or with [GitHub Actions](#github-actions-cicd)
5. Monitor deployments in the GitHub **Actions** tab, the ECS console and CloudWatch Logs

---

## Support

For issues or questions:
1. Check application logs: `docker logs <container_id>`
2. Review CloudWatch logs in AWS Console
3. Verify IAM roles and permissions
4. Check security group and network configuration

