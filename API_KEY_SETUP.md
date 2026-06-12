# Vertex AI ve Vercel Kurulum Rehberi

DilekceAsist artik Google AI Studio `GEMINI_API_KEY` kullanmaz. Gemini cagrilari server tarafinda `@google/genai` ile Vertex AI uzerinden yapilir.

Client tarafi hicbir zaman `VITE_GEMINI_*`, `GEMINI_API_KEY` veya servis hesabi credential degeri tasimamali. Browser kodu yalnizca `/api/gemini/*` endpointlerine istek atar.

## Gerekli Vercel Env Degerleri

Bu degerleri Vercel project settings icinde production, preview ve development ortamlarina ekleyin:

```bash
GOOGLE_PROJECT_ID=project-c08e386b-c884-4d10-bc9
GOOGLE_LOCATION=us-central1
GOOGLE_CLOUD_PROJECT=project-c08e386b-c884-4d10-bc9
GOOGLE_CLOUD_LOCATION=us-central1
GOOGLE_GENAI_USE_VERTEXAI=true
GEMINI_MODEL_NAME=gemini-2.5-pro
```

Vercel'de Application Default Credentials otomatik bulunmaz. Bu nedenle credential icin asagidaki server-only sensitive env degiskenlerinden yalnizca birini ekleyin:

```bash
GOOGLE_APPLICATION_CREDENTIALS_JSON=<full service account JSON>
# veya
GOOGLE_APPLICATION_CREDENTIALS_BASE64=<base64 encoded service account JSON>
```

Bu projede GCP org policy `constraints/iam.disableServiceAccountKeyCreation` servis hesabi key uretimini engelleyebilir. Bu durumda `gcloud auth application-default login` ile olusan `authorized_user` ADC JSON'u da base64 olarak `GOOGLE_APPLICATION_CREDENTIALS_BASE64` icinde kullanilabilir. Uzun vadede tercih edilen cozum service account key yerine Workload Identity Federation/OIDC ile keyless auth kurmaktir.

Kod ayrica su alternatif credential adlarini da kabul eder:

```bash
GOOGLE_SERVICE_ACCOUNT_JSON=
GOOGLE_SERVICE_ACCOUNT_JSON_BASE64=
```

## Model Override Degerleri

Varsayilan model `GEMINI_MODEL_NAME` ile belirlenir. Gerekirse bu server-only override degerleri eklenebilir:

```bash
GEMINI_PETITION_MODEL_NAME=gemini-2.5-pro
GEMINI_STABLE_FALLBACK_MODEL_NAME=gemini-2.5-pro
GEMINI_LEGAL_SUMMARIZER_MODEL_NAME=gemini-2.5-pro
GEMINI_FLASH_PREVIEW_MODEL_NAME=gemini-2.5-pro
GEMINI_DOCUMENT_ANALYZER_MODEL_NAME=gemini-2.5-pro
GEMINI_LEGAL_SEARCH_MODEL_NAME=gemini-2.5-pro
GEMINI_LEGAL_QUERY_EXPANSION_MODEL_NAME=gemini-2.5-pro
GEMINI_EMBEDDING_MODEL_NAME=text-embedding-004
GEMINI_DOMAIN_SIGNAL_PRODUCER_MODEL_NAME=gemini-2.5-pro
GEMINI_DOMAIN_SIGNAL_CRITIC_MODEL_NAME=gemini-2.5-pro
GEMINI_DOMAIN_SIGNAL_ARBITER_MODEL_NAME=gemini-2.5-pro
```

Bu degiskenlerin hicbirini `VITE_` prefix'i ile eklemeyin. `VITE_*` degerleri Vite tarafindan browser bundle'a gomulur.

## Yerel Gelistirme

Yerelde ADC kullanmak icin Google Cloud CLI ile oturum acin:

```bash
gcloud auth application-default login
```

Ardindan `.env.local` icinde en az su degerler bulunmali:

```bash
GOOGLE_PROJECT_ID=project-c08e386b-c884-4d10-bc9
GOOGLE_LOCATION=us-central1
GOOGLE_GENAI_USE_VERTEXAI=true
GEMINI_MODEL_NAME=gemini-2.5-pro
```

Yerelde ADC kullanmiyorsaniz `.env.local` icine `GOOGLE_APPLICATION_CREDENTIALS_JSON` veya `GOOGLE_APPLICATION_CREDENTIALS_BASE64` ekleyebilirsiniz. Bu dosya git'e commit edilmemelidir.

## Vercel CLI Ile Ekleme

Bu Vercel CLI surumu `env add` icin tek ortam kabul eder. Non-secret degerleri her ortam icin ayri ekleyin:

```bash
echo project-c08e386b-c884-4d10-bc9 | vercel env add GOOGLE_PROJECT_ID production
echo project-c08e386b-c884-4d10-bc9 | vercel env add GOOGLE_PROJECT_ID preview
echo project-c08e386b-c884-4d10-bc9 | vercel env add GOOGLE_PROJECT_ID development

echo us-central1 | vercel env add GOOGLE_LOCATION production
echo us-central1 | vercel env add GOOGLE_LOCATION preview
echo us-central1 | vercel env add GOOGLE_LOCATION development
```

Kalan model/env degerleri ve sensitive credential icin Vercel Dashboard kullanmak daha guvenlidir:

```text
Project Settings -> Environment Variables -> Add New
Name: GOOGLE_APPLICATION_CREDENTIALS_BASE64
Environment: Production, Preview, Development
Type: Sensitive
```

## Kontrol

1. Vercel env listesinde `GOOGLE_PROJECT_ID`, `GOOGLE_LOCATION`, `GOOGLE_GENAI_USE_VERTEXAI` ve credential degiskenlerinden biri bulunmali.
2. Deploy sonrasi `/api/gemini/rewrite` gibi Gemini endpointleri server tarafinda Vertex client olusturabilmeli.
3. Repo veya Vercel client env listesinde `VITE_GEMINI_*` veya `GEMINI_API_KEY` bulunmamali.
