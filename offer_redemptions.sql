BEGIN;

CREATE TABLE public.online_offer_redemptions (
  order_id uuid PRIMARY KEY REFERENCES public.online_offer_orders(id) ON DELETE RESTRICT,
  code text NOT NULL UNIQUE CHECK (code ~ '^[0-9]{6}$'),
  qr_token uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  expires_at timestamptz NOT NULL,
  redeemed_at timestamptz,
  redeemed_by text CHECK (redeemed_by IN ('admin', 'staff')),
  CHECK ((redeemed_at IS NULL) = (redeemed_by IS NULL))
);

ALTER TABLE public.online_offer_redemptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.online_offer_redemptions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.online_offer_redemptions TO service_role;

CREATE FUNCTION public.issue_online_offer_test_ticket(p_order_id uuid, p_paid_at timestamptz)
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  candidate text;
BEGIN
  FOR attempt IN 1..20 LOOP
    IF EXISTS (SELECT 1 FROM public.online_offer_redemptions WHERE order_id = p_order_id) THEN
      RETURN;
    END IF;
    candidate := lpad((((('x' || substr(gen_random_uuid()::text, 1, 8))::bit(32)::bigint) % 1000000))::text, 6, '0');
    INSERT INTO public.online_offer_redemptions (order_id, code, expires_at)
    VALUES (p_order_id, candidate, p_paid_at + interval '7 days')
    ON CONFLICT DO NOTHING;
    IF FOUND THEN RETURN; END IF;
  END LOOP;
  RAISE EXCEPTION 'Could not issue a unique test ticket';
END;
$$;

CREATE FUNCTION public.issue_online_offer_test_ticket_on_payment()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  PERFORM public.issue_online_offer_test_ticket(NEW.id, NEW.paid_at);
  RETURN NEW;
END;
$$;

CREATE TRIGGER issue_online_offer_test_ticket
AFTER UPDATE OF paid_at ON public.online_offer_orders
FOR EACH ROW
WHEN (OLD.paid_at IS NULL AND NEW.paid_at IS NOT NULL)
EXECUTE FUNCTION public.issue_online_offer_test_ticket_on_payment();

SELECT public.issue_online_offer_test_ticket(id, paid_at)
FROM public.online_offer_orders WHERE paid_at IS NOT NULL;

CREATE FUNCTION public.redeem_online_offer_test_ticket(p_code text, p_token uuid, p_actor text)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  ticket public.online_offer_redemptions%ROWTYPE;
  item_name text;
  redeemed_time timestamptz;
BEGIN
  IF (p_code IS NULL) = (p_token IS NULL) OR p_actor IS NULL OR p_actor NOT IN ('admin', 'staff') THEN
    RETURN jsonb_build_object('error', 'invalid');
  END IF;
  SELECT r.* INTO ticket
  FROM public.online_offer_redemptions AS r
  JOIN public.online_offer_orders AS o ON o.id = r.order_id
  WHERE o.paid_at IS NOT NULL AND (r.code = p_code OR r.qr_token = p_token)
  FOR UPDATE OF r;
  IF NOT FOUND THEN RETURN jsonb_build_object('error', 'invalid'); END IF;
  IF ticket.redeemed_at IS NOT NULL THEN RETURN jsonb_build_object('error', 'used'); END IF;
  redeemed_time := clock_timestamp();
  IF ticket.expires_at <= redeemed_time THEN RETURN jsonb_build_object('error', 'expired'); END IF;

  UPDATE public.online_offer_redemptions SET redeemed_at = redeemed_time, redeemed_by = p_actor
  WHERE order_id = ticket.order_id;
  SELECT offer_name INTO item_name FROM public.online_offer_orders WHERE id = ticket.order_id;
  RETURN jsonb_build_object('name', item_name, 'redeemed_at', redeemed_time);
END;
$$;

REVOKE ALL ON FUNCTION public.issue_online_offer_test_ticket(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.issue_online_offer_test_ticket_on_payment() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.redeem_online_offer_test_ticket(text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.issue_online_offer_test_ticket(uuid, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.issue_online_offer_test_ticket_on_payment() TO service_role;
GRANT EXECUTE ON FUNCTION public.redeem_online_offer_test_ticket(text, uuid, text) TO service_role;

COMMIT;
