BEGIN;

CREATE TABLE public.online_offer_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  enabled boolean NOT NULL DEFAULT false
);

INSERT INTO public.online_offer_settings (id) VALUES (true);

CREATE TABLE public.online_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  description text NOT NULL CHECK (char_length(description) BETWEEN 1 AND 500),
  original_cents integer NOT NULL CHECK (original_cents BETWEEN 1 AND 1000000),
  promo_cents integer NOT NULL CHECK (promo_cents > 0 AND promo_cents < original_cents),
  stock integer CHECK (stock BETWEEN 0 AND 100000),
  expires_at timestamptz,
  position integer NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 100000),
  active boolean NOT NULL DEFAULT false,
  image_jpeg text CHECK (char_length(image_jpeg) BETWEEN 4 AND 480000),
  has_image boolean GENERATED ALWAYS AS (image_jpeg IS NOT NULL) STORED,
  CHECK (NOT active OR has_image)
);

ALTER TABLE public.online_offer_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.online_offers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.online_offer_settings, public.online_offers FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.online_offer_settings, public.online_offers TO service_role;

COMMIT;
