BEGIN;

CREATE TABLE public.online_offer_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL UNIQUE,
  offer_id uuid REFERENCES public.online_offers(id) ON DELETE SET NULL,
  offer_name text NOT NULL,
  email text NOT NULL CHECK (char_length(email) <= 254 AND email LIKE '%@%.invalid'),
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 minutes'),
  paid_at timestamptz
);

CREATE INDEX online_offer_orders_recent ON public.online_offer_orders (created_at DESC, id DESC);
CREATE INDEX online_offer_orders_offer ON public.online_offer_orders (offer_id);
ALTER TABLE public.online_offer_orders ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.online_offer_orders FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.online_offer_orders TO service_role;

CREATE FUNCTION public.create_online_offer_test_order(p_offer_id uuid, p_request_id uuid, p_email text)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  item public.online_offers%ROWTYPE;
  purchase public.online_offer_orders%ROWTYPE;
BEGIN
  SELECT * INTO purchase FROM public.online_offer_orders WHERE request_id = p_request_id;
  IF NOT FOUND THEN
    PERFORM id FROM public.online_offer_settings WHERE id AND enabled FOR SHARE;
    IF NOT FOUND THEN RETURN jsonb_build_object('error', 'unavailable'); END IF;

    SELECT * INTO item FROM public.online_offers
    WHERE id = p_offer_id AND active AND (expires_at IS NULL OR expires_at > clock_timestamp())
      AND (stock IS NULL OR stock > 0)
    FOR SHARE;
    IF NOT FOUND THEN RETURN jsonb_build_object('error', 'unavailable'); END IF;

    INSERT INTO public.online_offer_orders (request_id, offer_id, offer_name, email, amount_cents)
    VALUES (p_request_id, item.id, item.name, p_email, item.promo_cents)
    ON CONFLICT (request_id) DO NOTHING
    RETURNING * INTO purchase;

    IF NOT FOUND THEN
      SELECT * INTO purchase FROM public.online_offer_orders WHERE request_id = p_request_id;
    END IF;
  END IF;

  IF purchase.offer_id IS DISTINCT FROM p_offer_id OR purchase.email IS DISTINCT FROM p_email THEN
    RETURN jsonb_build_object('error', 'conflict');
  END IF;

  RETURN jsonb_build_object('id', purchase.id, 'amount_cents', purchase.amount_cents,
    'status', CASE WHEN purchase.paid_at IS NOT NULL THEN 'test_paid'
                   WHEN purchase.expires_at <= clock_timestamp() THEN 'expired' ELSE 'pending' END);
END;
$$;

CREATE FUNCTION public.pay_online_offer_test_order(p_id uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  purchase public.online_offer_orders%ROWTYPE;
  reference uuid;
  item public.online_offers%ROWTYPE;
  paid_time timestamptz;
BEGIN
  -- Lock offers before orders, matching offer deletion and its referential update.
  SELECT offer_id INTO reference FROM public.online_offer_orders WHERE id = p_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('error', 'missing'); END IF;

  PERFORM id FROM public.online_offer_settings WHERE id FOR SHARE;
  SELECT * INTO item FROM public.online_offers WHERE id = reference FOR NO KEY UPDATE;
  SELECT * INTO purchase FROM public.online_offer_orders WHERE id = p_id FOR UPDATE;

  IF purchase.paid_at IS NOT NULL THEN
    RETURN jsonb_build_object('id', p_id, 'status', 'test_paid');
  END IF;
  paid_time := clock_timestamp();
  IF purchase.expires_at <= paid_time THEN RETURN jsonb_build_object('error', 'expired'); END IF;

  IF item.id IS NULL OR NOT item.active OR
    (item.expires_at IS NOT NULL AND item.expires_at <= paid_time) OR item.stock = 0 OR
    NOT EXISTS (SELECT 1 FROM public.online_offer_settings WHERE id AND enabled) THEN
    RETURN jsonb_build_object('error', 'unavailable');
  END IF;

  IF item.stock IS NOT NULL THEN
    UPDATE public.online_offers SET stock = stock - 1 WHERE id = item.id;
  END IF;

  UPDATE public.online_offer_orders SET paid_at = paid_time WHERE id = p_id;
  RETURN jsonb_build_object('id', p_id, 'status', 'test_paid');
END;
$$;

REVOKE ALL ON FUNCTION public.create_online_offer_test_order(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.pay_online_offer_test_order(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_online_offer_test_order(uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.pay_online_offer_test_order(uuid) TO service_role;

COMMIT;
